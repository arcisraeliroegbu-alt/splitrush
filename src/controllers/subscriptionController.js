// Listings and joining. Only the server decides prices, seats and eligibility.
const db = require('../config/database');
const C = require('../config/constants');
const { AppError, asyncHandler } = require('../utils/errors');
const pricing = require('../services/pricingService');
const seats = require('../services/seatService');
const payments = require('../services/paymentService');
const trust = require('../services/trustService');
const { toOffer } = require('../utils/offers');
const { audit } = require('../utils/audit');
const credentials = require('../services/credentialService');
const { isSecretMethod } = require('../utils/accessMethods');
const { avatarUri } = require('../utils/avatar');
const { whatsappDigits } = require('../utils/phone');

const AVAILABLE_SQL = `GREATEST(0, s.total_seats - (
  (SELECT count(*) FROM memberships m WHERE m.subscription_id = s.id AND m.status = ANY($1))
  + (SELECT count(*) FROM seat_reservations r WHERE r.subscription_id = s.id AND r.status = ANY($2)))) AS available_seats`;

// A listing members can see: live, approved, on an eligible service and plan, and (Password / Invite
// link) with its access details saved. Used by the public list and the search suggestions.
const OWNER_ACTIVE_SQL = `(s.ownership_type='official' OR EXISTS (SELECT 1 FROM users ou WHERE ou.id=s.owner_id AND ou.account_status='active'))`;   // audit M-4
const PUBLISHED_SQL = `s.status='active' AND s.approval_status='approved' AND ${OWNER_ACTIVE_SQL}
        AND sv.status='active' AND sv.eligibility_status='approved'
        AND (p.id IS NULL OR p.status='active')
        AND (s.sharing_method NOT IN ('credentials','invite_link') OR EXISTS (SELECT 1 FROM subscription_credentials sc WHERE sc.subscription_id = s.id))`;

// Only services that passed the provider-terms review are shown (launch gate, spec section 3).
exports.listServices = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT sv.id,sv.name,sv.slug,sv.description,sv.logo_path,c.name AS category_name
       FROM services sv LEFT JOIN categories c ON c.id=sv.category_id
      WHERE sv.status='active' AND sv.eligibility_status='approved'
      ORDER BY sv.name`);
  res.json(rows);
});

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

// A purchase that went through: every membership is created only after a verified payment
// (membershipService.activateFromPayment). Seats cancelled because they were never delivered, and
// refunded seats, are not counted. Renewals extend the same membership, so they are not counted twice.
const SOLD_SQL = `(SELECT count(*) FROM memberships sm
                    WHERE sm.subscription_id = s.id
                      AND sm.status NOT IN ('cancelled_no_delivery','refunded'))::int AS sold_count`;

// ?sort= for Home's carousels. Both keep only listings with a free seat (filtered here, not in the
// browser) and leave out the signed-in member's own listings.
//   best_selling: most purchases first (listings with at least one), newest first on a tie.
//   newest:       most recently published first.
const LIST_SORTS = {
  best_selling: { where: 'q.sold_count > 0', order: 'q.sold_count DESC, q.created_at DESC' },
  newest: { where: 'TRUE', order: 'q.created_at DESC' },
};

// Published listings only. ?limit= lets the "My subs" catalogue ask for more than the default page.
exports.list = asyncHandler(async (req, res) => {
  const requested = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(requested)
    ? Math.min(Math.max(requested, 1), MAX_LIST_LIMIT)
    : DEFAULT_LIST_LIMIT;
  const sort = Object.prototype.hasOwnProperty.call(LIST_SORTS, req.query.sort) ? LIST_SORTS[req.query.sort] : null;
  // Unsorted: the original list (featured first, then newest), unchanged.
  const outer = sort
    ? { where: `q.available_seats > 0 AND ${sort.where} AND ($4::uuid IS NULL OR q.owner_id IS DISTINCT FROM $4::uuid)`, order: sort.order }
    : { where: 'TRUE', order: 'q.is_featured DESC, q.created_at DESC' };
  const params = [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION, limit];
  if (sort) params.push((req.user && req.user.id) || null);
  const { rows } = await db.query(
    `SELECT * FROM (
     SELECT s.id,s.title,s.description,s.plan_price,s.original_price,s.currency,s.approval_mode,
            s.created_at,s.total_seats,s.owner_id,s.ownership_type,s.sharing_method,s.is_featured,
            s.billing_period,p.name AS plan_name,u.full_name AS member_host_name,u.username AS host_username,
            CASE WHEN s.ownership_type='official' THEN 'SplitRush Official Store' ELSE u.full_name END AS host_name,
            CASE WHEN s.ownership_type='official' THEN 'verified' ELSE op.verification_status END AS verification_status,
            sv.name AS service_name,sv.slug AS service_slug,sv.logo_path,cat.name AS category_name,
            CASE WHEN cat.status='active' THEN cat.id END AS category_id,
            CASE WHEN cat.status='active' THEN cat.slug END AS category_slug,${AVAILABLE_SQL},
            ${SOLD_SQL}
       FROM subscriptions s JOIN services sv ON sv.id = s.service_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
       LEFT JOIN categories cat ON cat.id=sv.category_id
       LEFT JOIN users u ON u.id = s.owner_id
       LEFT JOIN owner_profiles op ON op.user_id = s.owner_id
      WHERE ${PUBLISHED_SQL}
     ) q
      WHERE ${outer.where}
      ORDER BY ${outer.order} LIMIT $3`, params);
  // available_seats is display-only; the server re-checks under a lock at purchase time.
  // toOffer adds the plan-card fields (seatsLeft, filledPct, discountPct, hostBadge…) used by the UI.
  res.json(rows.map(toOffer));
});

// Search suggestions (landing and Explore search bars): the published listings with a free seat whose
// service matches the typed text, grouped by who sells them. "official" = the SplitRush Official Store;
// "verified" = members whose seller verification is approved and whose account is active. Each result
// is ONE listing (its id opens that listing's details window), with public fields only: service name,
// slug and logo, plan name, seat price (kobo) and billing period. Never the seller.
const SUGGESTIONS_PER_GROUP = 6;
const rankOf = (name, q) => {
  const lower = name.toLowerCase();
  if (lower.startsWith(q)) return 0;                                  // "net" → Netflix
  if (lower.split(/[^a-z0-9]+/).some((word) => word.startsWith(q))) return 1;   // "pro" → Canva Pro
  return 2;                                                           // anywhere in the name
};
exports.suggestions = asyncHandler(async (req, res) => {
  const q = req.query.q.toLowerCase();
  const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;   // typed % and _ match literally
  const { rows } = await db.query(
    `SELECT CASE WHEN s.ownership_type='official' THEN 'official' ELSE 'verified' END AS source,
            s.id,sv.name,sv.slug,sv.logo_path,p.name AS plan_name,s.plan_price,s.billing_period
       FROM subscriptions s JOIN services sv ON sv.id = s.service_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
       LEFT JOIN users u ON u.id = s.owner_id
       LEFT JOIN owner_profiles op ON op.user_id = s.owner_id
      WHERE ${PUBLISHED_SQL}
        AND sv.name ILIKE $3
        AND (s.ownership_type='official'
             OR (s.ownership_type='member' AND op.verification_status='verified' AND u.account_status='active'))
        AND s.total_seats > (SELECT count(*) FROM memberships m WHERE m.subscription_id = s.id AND m.status = ANY($1))
                          + (SELECT count(*) FROM seat_reservations r WHERE r.subscription_id = s.id AND r.status = ANY($2))`,
    [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION, pattern]);
  const group = (source) => rows.filter((row) => row.source === source)
    .map(({ id, name, slug, logo_path: logoPath, plan_name: plan, plan_price: price, billing_period: period }) => ({
      id, name, slug, logoPath, plan: plan || null, price: Number(price), period, rank: rankOf(name, q),
    }))
    .sort((a, b) => a.rank - b.rank || a.name.length - b.name.length || a.name.localeCompare(b.name) || a.price - b.price)
    .slice(0, SUGGESTIONS_PER_GROUP)
    .map(({ rank, ...item }) => item);
  res.set('Cache-Control', 'public, max-age=30');
  res.json({ official: group('official'), verified: group('verified') });
});

exports.get = asyncHandler(async (req, res) => {
  const { rows: [s] } = await db.query(
    `SELECT s.id,s.title,s.description,s.plan_price,s.original_price,s.currency,s.approval_mode,
            s.status,s.created_at,s.total_seats,s.owner_id,s.ownership_type,s.sharing_method,
            s.billing_period,p.name AS plan_name,COALESCE(p.duration_days,30) AS duration_days,
            p.restrictions AS plan_restrictions,sv.sharing_rules,
            (SELECT ARRAY(SELECT jm.user_id FROM memberships jm
                           WHERE jm.subscription_id=s.id AND jm.status='active'
                           ORDER BY jm.created_at DESC LIMIT 4)) AS member_ids,
            CASE WHEN s.ownership_type='official' THEN 'SplitRush Official Store' ELSE u.full_name END AS host_name,
            CASE WHEN s.ownership_type='official' THEN 'verified' ELSE op.verification_status END AS verification_status,
            sv.name AS service_name,sv.logo_path,cat.name AS category_name,${AVAILABLE_SQL}
       FROM subscriptions s JOIN services sv ON sv.id = s.service_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
       LEFT JOIN categories cat ON cat.id=sv.category_id
       LEFT JOIN users u ON u.id = s.owner_id
       LEFT JOIN owner_profiles op ON op.user_id = s.owner_id
      WHERE s.id=$3 AND s.status='active' AND s.approval_status='approved' AND ${OWNER_ACTIVE_SQL}
        AND sv.status='active' AND sv.eligibility_status='approved'
        AND (p.id IS NULL OR p.status='active')
        AND (s.sharing_method NOT IN ('credentials','invite_link') OR EXISTS (SELECT 1 FROM subscription_credentials sc WHERE sc.subscription_id = s.id))`, [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION, req.params.id]);
  if (!s) throw new AppError(404, 'Listing not found');
  // Members are shown only as their generated avatars (src/utils/avatar.js): their ids and names never
  // leave the server. The Official Store shows the SplitRush badge instead of a member avatar.
  const { member_ids: memberIds, ...listing } = s;
  res.json({
    ...listing,
    host_avatar: s.ownership_type === 'official' ? null : avatarUri(s.owner_id),
    member_avatars: (memberIds || []).map(avatarUri),
    checkout: pricing.joinCheckoutBreakdown(s),
  });
});

// Pricing quote for the share flow and the admin Official Store form. The browser sends only the
// plan id and a percentage; the original price, seats, fees and seat price come from the server.
exports.quote = asyncHandler(async (req, res) => {
  const { plan, limits, breakdown } = await pricing.quoteForPlan(db, req.params.id, req.query.profitPercent);
  const { METHODS, serviceAllows, planAllows, LABEL } = require('../utils/accessMethods');
  res.json({
    plan: {
      id: plan.id, name: plan.name, serviceId: plan.service_id, serviceName: plan.service_name, logoPath: plan.logo_path,
      region: plan.region, billingPeriod: plan.billing_period, maxMemberSeats: plan.max_member_seats,
      accessMethods: METHODS.filter((m) => serviceAllows(plan, m) && planAllows(plan, m)).map((m) => ({ id: m, label: LABEL[m] })),
    },
    limits: { minPercent: limits.minBps / 100, maxPercent: limits.maxBps / 100, defaultPercent: limits.defaultBps / 100 },
    pricing: breakdown,
  });
});

// Member-hosted listing. Agreed pricing: the seat price is CALCULATED from the plan's original
// price, the plan's member seats (all sold; the sharer's own seat is outside them) and the
// sharer's 15-25% profit. The browser never sends prices or seat counts.
exports.create = asyncHandler(async (req, res) => {
  const b = req.body;
  // Agreed: admin accounts don't sell as members (they would review their own offers, cases and
  // earnings). SplitRush sells through the Official Store instead.
  if (req.user.role === 'admin') {
    throw new AppError(403, 'Admin accounts sell through the Official Store (Admin → Listings), not as members.', 'ADMIN_NOT_SHARER');
  }
  const { rows: [profile] } = await db.query('SELECT * FROM owner_profiles WHERE user_id = $1', [req.user.id]);
  if (!profile) throw new AppError(403, 'Subscription owner profile not found');
  trust.assertCanSell(profile.trust_tier);
  // Password and Invite link offers carry their access details from the start (entered in the share
  // wizard); only that method's fields are kept. Invited offers have none: the host emails each
  // member an invite after they pay.
  const accessValue = isSecretMethod(b.sharingMethod) ? credentials.accessValueFor(b.sharingMethod, b.accessDetails) : null;
  if (b.memberWhatsapp) await assertWhatsappPhone(req.user.id);
  const created = await db.withTransaction(async (c) => {
    const { plan, pricing: p, columns } = await pricing.priceListingFromPlan(c, { planId: b.planId, profitPercent: b.profitPercent, sharingMethod: b.sharingMethod });
    // New and restricted sharers run a limited number of listings at a time (agreed: 1, any plan
    // size). The profile row is locked so two simultaneous requests can't both pass.
    await c.query('SELECT 1 FROM owner_profiles WHERE user_id = $1 FOR UPDATE', [req.user.id]);
    await trust.assertCanOpenListing(c, req.user.id);
    const title = (b.title && b.title.trim()) || `${plan.service_name} ${plan.name}`.slice(0, 120);
    const { rows: [s] } = await c.query(
      `INSERT INTO subscriptions(owner_id,service_id,plan_id,title,description,approval_mode,status,approval_status,sharing_method,
              provider_attestation_at,provider_attestation_text,access_instructions,
              plan_price,original_price,total_seats,sellable_seats,pricing_model,profit_bps,original_cost,gross_profit,
              profit_fee_bps,profit_fee_per_seat,profit_fee_total,net_profit,selling_price,billing_period,member_whatsapp_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,'pending_review','pending',$7,now(),
              'I confirm I am authorised to share this plan according to the provider terms.',$8,
              $9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *`,
      [req.user.id, plan.service_id, plan.id, title, b.description || null, b.approvalMode, b.sharingMethod, b.accessInstructions || null,
        columns.plan_price, columns.original_price, columns.total_seats, columns.sellable_seats, columns.pricing_model, columns.profit_bps,
        columns.original_cost, columns.gross_profit, columns.profit_fee_bps, columns.profit_fee_per_seat, columns.profit_fee_total,
        columns.net_profit, columns.selling_price, columns.billing_period, Boolean(b.memberWhatsapp)]);
    await audit(c, { userId: req.user.id, action: 'listing.create', entityType: 'subscription', entityId: s.id, details: { profitBps: p.profitBps, seatPrice: p.seatPrice, sharingMethod: b.sharingMethod } });
    // Stored encrypted with the offer (same transaction): shown only to paid members once it is live.
    if (accessValue) {
      await credentials.store(c, s.id, accessValue, req.user.id);
      await audit(c, { userId: req.user.id, action: 'subscription.credentials_update', entityType: 'subscription', entityId: s.id });
    }
    return { ...s, pricing: p, accessDetailsSaved: Boolean(accessValue) };
  });
  res.status(201).json(created);
});

// "DM Vendor" needs a registered phone that WhatsApp can open (a valid Nigerian number).
async function assertWhatsappPhone(userId) {
  const { rows: [u] } = await db.query('SELECT phone FROM users WHERE id=$1', [userId]);
  if (!u || !whatsappDigits(u.phone)) {
    throw new AppError(422, 'Your account has no phone number WhatsApp can open. Contact support to add one.', 'PHONE_REQUIRED');
  }
}

// The sharer switches "Members can WhatsApp me" for one of their own member offers.
exports.setWhatsapp = asyncHandler(async (req, res) => {
  const enabled = req.body.enabled;
  if (enabled) await assertWhatsappPhone(req.user.id);
  const result = await db.withTransaction(async (c) => {
    const { rows: [s] } = await c.query('SELECT id,owner_id,ownership_type,status FROM subscriptions WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!s || s.owner_id !== req.user.id || s.ownership_type !== 'member') throw new AppError(404, 'Listing not found');
    if (s.status === 'closed') throw new AppError(409, 'This offer is closed', 'LISTING_CLOSED');
    await c.query('UPDATE subscriptions SET member_whatsapp_enabled=$2,updated_at=now() WHERE id=$1', [s.id, enabled]);
    await audit(c, { userId: req.user.id, action: 'listing.whatsapp', entityType: 'subscription', entityId: s.id, details: { enabled } });
    return { id: s.id, memberWhatsapp: enabled };
  });
  res.json(result);
});

exports.update = asyncHandler(async (req, res) => {
  const b = req.body;
  const updated = await db.withTransaction(async (client) => {
    const { rows: [s] } = await client.query('SELECT * FROM subscriptions WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!s || (s.owner_id !== req.user.id && req.user.role !== 'admin')) throw new AppError(404, 'Listing not found');
    if (req.user.role !== 'admin' && b.status && !['paused','closed'].includes(b.status)) {
      throw new AppError(403, 'Only an admin can publish or archive a listing');
    }
    // Profit-share listings: prices and seats are calculated, never edited directly. The owner may
    // change the profit % (recalculated from the plan, back to review); seats stay the plan's seats.
    if (s.pricing_model === 'profit_share') {
      if (b.planPrice !== undefined || b.totalSeats !== undefined) {
        throw new AppError(422, 'Prices and seats are calculated from the plan. Change the profit percentage instead.', 'CALCULATED_PRICING');
      }
      let priced = null;
      if (b.profitPercent !== undefined) {
        priced = await pricing.priceListingFromPlan(client, { planId: s.plan_id, profitPercent: b.profitPercent, sharingMethod: s.sharing_method });
        const { rows: [taken] } = await client.query(
          `SELECT (SELECT count(*) FROM memberships WHERE subscription_id=$1 AND status=ANY($2))
                + (SELECT count(*) FROM seat_reservations WHERE subscription_id=$1 AND status=ANY($3)) AS n`,
          [s.id, C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION]);
        if (priced.columns.total_seats < Number(taken.n)) throw new AppError(422, 'The plan now has fewer seats than are already taken');
      }
      const changed = ['title', 'description'].some((key) => b[key] !== undefined) || Boolean(priced);
      const admin = req.user.role === 'admin';
      const approvalStatus = admin ? s.approval_status : (changed ? 'pending' : s.approval_status);
      const status = admin ? (b.status || s.status) : (changed ? 'pending_review' : (b.status || s.status));
      const k = priced ? priced.columns : null;
      const { rows: [result] } = await client.query(
        `UPDATE subscriptions SET title=COALESCE($2,title), description=COALESCE($3,description), status=$4, approval_status=$5,
                plan_price=COALESCE($6,plan_price), original_price=COALESCE($7,original_price), total_seats=COALESCE($8,total_seats),
                sellable_seats=COALESCE($8,sellable_seats), profit_bps=COALESCE($9,profit_bps), original_cost=COALESCE($7,original_cost),
                gross_profit=COALESCE($10,gross_profit), profit_fee_bps=COALESCE($11,profit_fee_bps), profit_fee_per_seat=COALESCE($12,profit_fee_per_seat),
                profit_fee_total=COALESCE($13,profit_fee_total), net_profit=COALESCE($14,net_profit), selling_price=COALESCE($15,selling_price),
                updated_at=now() WHERE id=$1 RETURNING *`,
        [s.id, b.title, b.description, status, approvalStatus, k && k.plan_price, k && k.original_price, k && k.total_seats, k && k.profit_bps,
          k && k.gross_profit, k && k.profit_fee_bps, k && k.profit_fee_per_seat, k && k.profit_fee_total, k && k.net_profit, k && k.selling_price]);
      await audit(client, { userId: req.user.id, action: 'listing.update', entityType: 'subscription', entityId: s.id, details: { profitBps: k && k.profit_bps } });
      return { ...result, pricing: pricing.listingPricingSummary(result) };
    }
    if (b.profitPercent !== undefined) throw new AppError(422, 'This listing uses an older price. Ask SplitRush to re-price it.', 'LEGACY_PRICING');
    if (b.planPrice !== undefined) await pricing.assertPriceAllowed(b.planPrice);
    const { rows: [counts] } = await client.query(
      `SELECT (SELECT count(*) FROM memberships WHERE subscription_id=$1 AND status=ANY($2))
            + (SELECT count(*) FROM seat_reservations WHERE subscription_id=$1 AND status=ANY($3)) AS taken`,
      [s.id, C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION]);
    if (b.totalSeats !== undefined && b.totalSeats < Number(counts.taken)) {
      throw new AppError(422, 'Cannot reduce seats below the number already occupied or reserved');
    }
    const changed = ['title','description','planPrice','totalSeats'].some((key) => b[key] !== undefined);
    const approvalStatus = req.user.role === 'admin' ? s.approval_status : (changed ? 'pending' : s.approval_status);
    const status = req.user.role === 'admin'
      ? (b.status || s.status)
      : (changed ? 'pending_review' : (b.status || s.status));
    const { rows: [result] } = await client.query(
      `UPDATE subscriptions SET title=COALESCE($2,title),description=COALESCE($3,description),
              plan_price=COALESCE($4,plan_price),total_seats=COALESCE($5,total_seats),
              status=$6,approval_status=$7,updated_at=now() WHERE id=$1 RETURNING *`,
      [s.id, b.title, b.description, b.planPrice, b.totalSeats, status, approvalStatus]);
    return result;
  });
  res.json(updated);
});

// Automatic listings go straight to checkout; manual listings create a request first (no payment yet).
exports.join = asyncHandler(async (req, res) => {
  if (req.body.termsAccepted !== true) {
    throw new AppError(422, 'Accept the subscription sharing terms before continuing');
  }
  const { rows: [s] } = await db.query(
    `SELECT approval_mode FROM subscriptions WHERE id=$1 AND status='active' AND approval_status='approved'`,
    [req.params.id]);
  if (!s) throw new AppError(404, 'Listing not found');
  if (s.approval_mode === 'manual') return res.status(202).json(await seats.createJoinRequest(req.user.id, req.params.id));
  res.status(201).json(await payments.startCheckout({
    userId: req.user.id,
    subscriptionId: req.params.id,
    termsAccepted: true,
  }));
});

exports.approveRequest = asyncHandler(async (req, res) => res.json(await seats.approveJoinRequest(req.user.id, req.params.id)));
exports.rejectRequest = asyncHandler(async (req, res) => res.json(await seats.rejectJoinRequest(req.user.id, req.params.id)));

exports.listBookmarks = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT s.id,s.title,s.plan_price,s.original_price,sv.name AS service_name,sv.logo_path
       FROM listing_bookmarks b JOIN subscriptions s ON s.id=b.subscription_id
       JOIN services sv ON sv.id=s.service_id
      WHERE b.user_id=$1 AND s.status='active' AND s.approval_status='approved'
        AND sv.status='active' AND sv.eligibility_status='approved'
      ORDER BY b.created_at DESC`, [req.user.id]);
  res.json(rows);
});

exports.addBookmark = asyncHandler(async (req, res) => {
  const { rows: [listing] } = await db.query(
    `SELECT s.id FROM subscriptions s JOIN services sv ON sv.id=s.service_id
      WHERE s.id=$1 AND s.status='active' AND s.approval_status='approved'
        AND sv.status='active' AND sv.eligibility_status='approved'`,
    [req.params.id]);
  if (!listing) throw new AppError(404, 'Listing not found');
  await db.query(
    'INSERT INTO listing_bookmarks(user_id,subscription_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [req.user.id, listing.id]);
  res.status(204).end();
});

exports.removeBookmark = asyncHandler(async (req, res) => {
  await db.query('DELETE FROM listing_bookmarks WHERE user_id=$1 AND subscription_id=$2', [req.user.id, req.params.id]);
  res.status(204).end();
});

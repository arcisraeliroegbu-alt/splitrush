const path = require('path');
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { notify } = require('../services/notificationService');
const { getPrivateEvidencePath, storeUploadedFile, removeUploadedFile } = require('../middleware/uploads');
const pricing = require('../services/pricingService');
const { assertMethodAllowed, isSecretMethod } = require('../utils/accessMethods');
const credentials = require('../services/credentialService');

const OWNER_SUSPENDED = 'This sharer\'s account is suspended. Reactivate the member before putting their offer on sale.';
const LIVE_MEMBERSHIPS = ['pending_invitation','active','disputed'];
const LIVE_RESERVATIONS = ['active','pending_payment_hold'];

async function assertSharingAllowed(client, planId, serviceId, method) {
  const { rows: [plan] } = await client.query(
    `SELECT p.id, p.status AS plan_status, p.sharing_methods, p.max_member_seats, p.billing_period,
            sv.status AS service_status, sv.eligibility_status,
            sv.invitation_sharing_allowed, sv.credential_sharing_allowed, sv.invite_link_sharing_allowed
       FROM subscription_plans p JOIN services sv ON sv.id = p.service_id
      WHERE p.id = $1 AND sv.id = $2`, [planId, serviceId]);
  if (!plan || plan.plan_status !== 'active') throw new AppError(422, 'Select an active plan for this service');
  if (plan.service_status !== 'active' || plan.eligibility_status !== 'approved') {
    throw new AppError(422, 'The service must be active and approved before it can be listed');
  }
  assertMethodAllowed(plan, plan, method);
  return plan;
}

exports.listListings = asyncHandler(async (req, res) => {
  const status = String(req.query.status || '').trim();
  const search = String(req.query.search || '').trim();
  const params = [LIVE_MEMBERSHIPS, LIVE_RESERVATIONS];
  const clauses = [];
  if (status) {
    params.push(status);
    clauses.push(`s.status = $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    clauses.push(`(s.title ILIKE $${params.length} OR sv.name ILIKE $${params.length} OR u.email ILIKE $${params.length})`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { rows } = await db.query(
    `SELECT s.id, s.title, s.description, s.plan_price, s.original_price, s.currency,
            s.total_seats, s.status, s.approval_status, s.ownership_type, s.sharing_method,
            s.is_featured, s.created_at, sv.name AS service_name, p.name AS plan_name,
            COALESCE(u.full_name, 'SplitRush Official Store') AS owner_name,
            u.email AS owner_email,
            (SELECT count(*)::int FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($1)) AS occupied_seats,
            (SELECT count(*)::int FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($2)) AS reserved_seats
       FROM subscriptions s JOIN services sv ON sv.id=s.service_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
       LEFT JOIN users u ON u.id=s.owner_id
       ${where}
      ORDER BY s.created_at DESC LIMIT 200`,
    params);
  res.json(rows);
});

exports.listApprovals = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT s.id, s.title, s.description, s.plan_price, s.total_seats, s.sharing_method,
            s.provider_attestation_at, s.provider_attestation_text, s.created_at,
            sv.name AS service_name, p.name AS plan_name, u.full_name AS owner_name,
            u.email AS owner_email, op.verification_status,
            (SELECT count(*)::int FROM listing_evidence e WHERE e.subscription_id=s.id) AS evidence_count
       FROM subscriptions s JOIN services sv ON sv.id=s.service_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
       LEFT JOIN users u ON u.id=s.owner_id
       LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
      WHERE s.approval_status IN ('pending','changes_requested')
      ORDER BY s.created_at ASC LIMIT 200`);
  res.json(rows);
});

// Official Store listing: same calculator as members (agreed). All revenue is SplitRush's.
exports.createOfficialListing = asyncHandler(async (req, res) => {
  const b = req.body;
  // Password and Invite link listings carry their access details from the start, as members' do:
  // without them the listing would stay hidden (nobody could be given access). Encrypted below.
  const accessValue = isSecretMethod(b.sharingMethod) ? credentials.accessValueFor(b.sharingMethod, b.accessDetails) : null;
  const listing = await db.withTransaction(async (client) => {
    const { plan, columns: k } = await pricing.priceListingFromPlan(client, { planId: b.planId, profitPercent: b.profitPercent, sharingMethod: b.sharingMethod });
    const { rows: [created] } = await client.query(
      `INSERT INTO subscriptions(owner_id,ownership_type,service_id,plan_id,title,description,plan_price,original_price,
             billing_period,total_seats,status,approval_status,sharing_method,is_featured,approval_mode,
             provider_attestation_at,provider_attestation_text,access_instructions,
             sellable_seats,pricing_model,profit_bps,original_cost,gross_profit,profit_fee_bps,profit_fee_per_seat,profit_fee_total,net_profit,selling_price)
       VALUES (NULL,'official',$1,$2,$3,$4,$5,$6,$7,$8,'active','approved',$9,$10,'automatic',now(),$11,$12,
               $13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       RETURNING *`,
      [plan.service_id, plan.id, (b.title && b.title.trim()) || `${plan.service_name} ${plan.name}`, b.description || null, k.plan_price, k.original_price,
        k.billing_period, k.total_seats, b.sharingMethod, Boolean(b.isFeatured),
        'Official Store listing: managed and fulfilled by SplitRush.', b.accessInstructions || null,
        k.sellable_seats, k.pricing_model, k.profit_bps, k.original_cost, k.gross_profit, k.profit_fee_bps, k.profit_fee_per_seat,
        k.profit_fee_total, k.net_profit, k.selling_price]);
    await client.query(
      `INSERT INTO listing_approval_history(subscription_id,admin_id,decision,feedback)
       VALUES ($1,$2,'approved','Created as an Official Store listing')`,
      [created.id, req.user.id]);
    await audit(client, { userId: req.user.id, action: 'listing.official_create', entityType: 'subscription', entityId: created.id });
    if (accessValue) {
      await credentials.store(client, created.id, accessValue, req.user.id);
      await audit(client, { userId: req.user.id, action: 'subscription.credentials_update', entityType: 'subscription', entityId: created.id });
    }
    return created;
  });
  res.status(201).json({ ...listing, accessDetailsSaved: Boolean(accessValue) });
});

exports.updateListing = asyncHandler(async (req, res) => {
  const b = req.body;
  const updated = await db.withTransaction(async (client) => {
    const { rows: [current] } = await client.query('SELECT * FROM subscriptions WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!current) throw new AppError(404, 'Listing not found');
    const { rows: [counts0] } = await client.query(
      `SELECT (SELECT count(*) FROM memberships WHERE subscription_id=$1 AND status=ANY($2))::int AS members,
              (SELECT count(*) FROM seat_reservations WHERE subscription_id=$1 AND status=ANY($3))::int AS holds`,
      [current.id, LIVE_MEMBERSHIPS, LIVE_RESERVATIONS]);
    // Publishing rules apply to every pricing model.
    if (b.status === 'active' && current.approval_status !== 'approved') {
      throw new AppError(409, 'Approve the listing before publishing it');
    }
    if (b.status === 'active') {
      const { rows: [eligibility] } = await client.query(
        `SELECT sv.status,sv.eligibility_status,op.verification_status,ou.account_status AS owner_status
           FROM services sv LEFT JOIN owner_profiles op ON op.user_id=$2 LEFT JOIN users ou ON ou.id=$2 WHERE sv.id=$1`,
        [current.service_id, current.owner_id]);
      if (!eligibility || eligibility.status !== 'active' || eligibility.eligibility_status !== 'approved'
          || (current.ownership_type === 'member' && eligibility.verification_status !== 'verified')) {
        throw new AppError(409, 'The service and member account must be eligible before publishing');
      }
      if (current.ownership_type === 'member' && eligibility.owner_status !== 'active') throw new AppError(409, OWNER_SUSPENDED, 'OWNER_SUSPENDED');
    }
    // Access method change: only while nobody holds or is buying a seat (paid members keep the
    // method they paid for), and only to a method the service and plan allow.
    if (b.sharingMethod !== undefined && b.sharingMethod !== current.sharing_method) {
      if (counts0.members + counts0.holds > 0) throw new AppError(409, 'The access method cannot change while members hold or are buying seats');
      if (!current.plan_id) throw new AppError(422, 'Attach a plan before changing the access method');
      await assertSharingAllowed(client, current.plan_id, current.service_id, b.sharingMethod);
      await client.query('UPDATE subscriptions SET sharing_method=$2, updated_at=now() WHERE id=$1', [current.id, b.sharingMethod]);
      current.sharing_method = b.sharingMethod;
    }
    // Profit-share pricing (new listings, or a deliberate admin re-price of a legacy listing):
    // calculated from the plan; direct price/seat edits are refused. Paid members keep what they paid.
    if (b.profitPercent !== undefined || current.pricing_model === 'profit_share') {
      if (b.planPrice !== undefined || b.originalPrice !== undefined || b.totalSeats !== undefined) {
        throw new AppError(422, 'Prices and seats are calculated from the plan. Change the profit percentage instead.', 'CALCULATED_PRICING');
      }
      if (b.profitPercent !== undefined) {
        if (!current.plan_id) throw new AppError(422, 'Attach a plan with an original price before re-pricing');
        const { columns: k } = await pricing.priceListingFromPlan(client, { planId: current.plan_id, profitPercent: b.profitPercent, sharingMethod: current.sharing_method });
        if (k.total_seats < counts0.members + counts0.holds) throw new AppError(422, 'The plan has fewer seats than are already taken');
        await client.query(
          `UPDATE subscriptions SET plan_price=$2, original_price=$3, total_seats=$4, sellable_seats=$4, pricing_model='profit_share',
                  profit_bps=$5, original_cost=$3, gross_profit=$6, profit_fee_bps=$7, profit_fee_per_seat=$8, profit_fee_total=$9,
                  net_profit=$10, selling_price=$11, billing_period=$12, pricing_review_required=false, updated_at=now() WHERE id=$1`,
          [current.id, k.plan_price, k.original_price, k.total_seats, k.profit_bps, k.gross_profit, k.profit_fee_bps,
            k.profit_fee_per_seat, k.profit_fee_total, k.net_profit, k.selling_price, k.billing_period]);
        await audit(client, { userId: req.user.id, action: 'listing.reprice', entityType: 'subscription', entityId: current.id, details: { profitBps: k.profit_bps, seatPrice: k.plan_price, from: current.pricing_model } });
      }
      const { rows: [result] } = await client.query(
        `UPDATE subscriptions SET title=COALESCE($2,title), description=COALESCE($3,description), status=COALESCE($4,status),
                paused_reason=CASE WHEN $4::text='active' THEN NULL ELSE paused_reason END,
                is_featured=COALESCE($5,is_featured), updated_at=now() WHERE id=$1 RETURNING *`,
        [current.id, b.title && b.title.trim(), b.description, b.status, b.isFeatured]);
      if (b.status && ['paused','active','archived'].includes(b.status)) {
        await client.query(`INSERT INTO listing_approval_history(subscription_id,admin_id,decision,feedback) VALUES ($1,$2,$3,$4)`,
          [current.id, req.user.id, b.status === 'active' ? 'resumed' : b.status, b.feedback || null]);
      }
      await audit(client, { userId: req.user.id, action: 'listing.update', entityType: 'subscription', entityId: current.id });
      return result;
    }
    if (b.planPrice !== undefined) await pricing.assertPriceAllowed(b.planPrice);
    if (b.originalPrice !== undefined && b.planPrice !== undefined && b.originalPrice < b.planPrice) {
      throw new AppError(422, 'Original price must be greater than or equal to the current price');
    }
    if (b.totalSeats !== undefined) {
      const { rows: [counts] } = await client.query(
        `SELECT (SELECT count(*) FROM memberships WHERE subscription_id=$1 AND status=ANY($2))
              + (SELECT count(*) FROM seat_reservations WHERE subscription_id=$1 AND status=ANY($3)) AS taken`,
        [current.id, LIVE_MEMBERSHIPS, LIVE_RESERVATIONS]);
      if (b.totalSeats < Number(counts.taken)) throw new AppError(422, 'Capacity cannot be lower than seats already occupied or reserved');
      if (current.plan_id) {
        const { rows: [plan] } = await client.query('SELECT max_member_seats FROM subscription_plans WHERE id=$1', [current.plan_id]);
        if (plan && b.totalSeats > plan.max_member_seats) throw new AppError(422, 'Listing capacity exceeds the selected plan limit');
      }
    }
    const originalPrice = b.originalPrice === undefined ? current.original_price : b.originalPrice;
    const planPrice = b.planPrice === undefined ? current.plan_price : b.planPrice;
    if (originalPrice !== null && originalPrice < planPrice) {
      throw new AppError(422, 'Original price must be greater than or equal to the current price');
    }
    const { rows: [result] } = await client.query(
      `UPDATE subscriptions SET title=COALESCE($2,title), description=COALESCE($3,description),
              plan_price=$4, original_price=$5, total_seats=COALESCE($6,total_seats),
              status=COALESCE($7,status), paused_reason=CASE WHEN $7::text='active' THEN NULL ELSE paused_reason END, is_featured=COALESCE($8,is_featured), updated_at=now()
        WHERE id=$1 RETURNING *`,
      [current.id, b.title && b.title.trim(), b.description, planPrice, originalPrice, b.totalSeats, b.status, b.isFeatured]);
    if (b.status && ['paused','active','archived'].includes(b.status)) {
      const decision = b.status === 'active' ? 'resumed' : b.status;
      await client.query(
        `INSERT INTO listing_approval_history(subscription_id,admin_id,decision,feedback) VALUES ($1,$2,$3,$4)`,
        [current.id, req.user.id, decision, b.feedback || null]);
    }
    await audit(client, { userId: req.user.id, action: 'listing.update', entityType: 'subscription', entityId: current.id });
    return result;
  });
  res.json(updated);
});

exports.reviewListing = asyncHandler(async (req, res) => {
  const { decision, feedback } = req.body;
  if (['rejected','changes_requested'].includes(decision) && !feedback?.trim()) {
    throw new AppError(422, 'Add feedback for a rejected or changes-requested listing');
  }
  const result = await db.withTransaction(async (client) => {
    const { rows: [listing] } = await client.query(
      `SELECT s.*, sv.status AS service_status, sv.eligibility_status, u.id AS member_owner_id, u.account_status AS owner_status,
              op.verification_status
         FROM subscriptions s JOIN services sv ON sv.id=s.service_id
         LEFT JOIN users u ON u.id=s.owner_id LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
        WHERE s.id=$1 FOR UPDATE OF s`, [req.params.id]);
    if (!listing) throw new AppError(404, 'Listing not found');
    if (listing.ownership_type === 'official') throw new AppError(409, 'Official Store listings do not use member approval');
    if (['approved', 'resumed'].includes(decision) && listing.owner_status !== 'active') throw new AppError(409, OWNER_SUSPENDED, 'OWNER_SUSPENDED');
    let status = 'pending_review';
    let approvalStatus = decision;
    if (decision === 'approved') {
      if (listing.verification_status !== 'verified') throw new AppError(409, 'Verify the member before publishing their listing');
      if (listing.service_status !== 'active' || listing.eligibility_status !== 'approved') {
        throw new AppError(409, 'The service must be active and approved before publishing this listing');
      }
      status = 'active';
    } else if (decision === 'paused') {
      if (listing.approval_status !== 'approved') throw new AppError(409, 'Only an approved listing can be paused');
      status = 'paused';
      approvalStatus = 'approved';
    } else if (decision === 'resumed') {
      if (listing.approval_status !== 'approved' || listing.service_status !== 'active' || listing.eligibility_status !== 'approved') {
        throw new AppError(409, 'Only an approved listing with an active eligible service can be resumed');
      }
      status = 'active';
      approvalStatus = 'approved';
    }
    const { rows: [updated] } = await client.query(
      `UPDATE subscriptions SET approval_status=$2,status=$3,paused_reason=CASE WHEN $3::text='active' THEN NULL ELSE paused_reason END,updated_at=now()
        WHERE id=$1 RETURNING *`,
      [listing.id, approvalStatus, status]);
    await client.query(
      `INSERT INTO listing_approval_history(subscription_id,admin_id,decision,feedback) VALUES ($1,$2,$3,$4)`,
      [listing.id, req.user.id, decision, feedback || null]);
    if (listing.owner_id) {
      const message = decision === 'approved'
        ? `Your listing "${listing.title}" was approved and is now published.`
        : decision === 'changes_requested'
          ? `Changes are requested for "${listing.title}". Review the feedback in your dashboard.`
          : decision === 'rejected'
            ? `Your listing "${listing.title}" was not approved. Review the feedback in your dashboard.`
            : `The status of "${listing.title}" was updated to ${status}.`;
      await notify(client, listing.owner_id, 'listing_review', message, { listingId: listing.id, decision, feedback: feedback || null });
    }
    await audit(client, { userId: req.user.id, action: `listing.${decision}`, entityType: 'subscription', entityId: listing.id, details: { feedback: feedback || null } });
    return updated;
  });
  res.json(result);
});

exports.uploadEvidence = asyncHandler(async (req, res) => {
  const { rows: [listing] } = await db.query(
    'SELECT owner_id FROM subscriptions WHERE id=$1',
    [req.params.id]);
  if (!listing || listing.owner_id !== req.user.id) throw new AppError(404, 'Listing not found');
  const file = await storeUploadedFile(req.file, 'evidence');
  try {
    const originalName = path.basename(req.file.originalname).replace(/[\r\n]/g, '').slice(0, 120) || 'evidence';
    const evidence = await db.withTransaction(async (client) => {
      const { rows: [locked] } = await client.query('SELECT id FROM subscriptions WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!locked) throw new AppError(404, 'Listing not found');
      const { rows: [count] } = await client.query('SELECT count(*)::int AS count FROM listing_evidence WHERE subscription_id=$1', [req.params.id]);
      if (count.count >= 10) throw new AppError(422, 'A listing can have no more than 10 evidence files');
      const { rows: [row] } = await client.query(
        `INSERT INTO listing_evidence(subscription_id,uploaded_by,storage_key,original_name,content_type,file_size)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,original_name,content_type,file_size,created_at`,
        [req.params.id, req.user.id, file.storageKey, originalName, file.contentType, file.fileSize]);
      return row;
    });
    res.status(201).json(evidence);
  } catch (error) {
    await removeUploadedFile('evidence', file.storageKey);
    throw error;
  }
});

exports.listEvidence = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT id,subscription_id,original_name,content_type,file_size,created_at,
            '/api/admin/evidence/' || id::text || '/file' AS file_url
       FROM listing_evidence WHERE subscription_id=$1 ORDER BY created_at DESC`,
    [req.params.id]);
  res.json(rows);
});

exports.downloadEvidence = asyncHandler(async (req, res) => {
  const { rows: [evidence] } = await db.query('SELECT * FROM listing_evidence WHERE id=$1', [req.params.evidenceId]);
  if (!evidence) throw new AppError(404, 'Evidence file not found');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Type', evidence.content_type);
  res.download(getPrivateEvidencePath(evidence.storage_key), evidence.original_name);
});

exports.markOfficialInvitationSent = asyncHandler(async (req, res) => {
  const result = await db.withTransaction(async (client) => {
    const { rows: [membership] } = await client.query(
      `SELECT m.*, s.title, s.ownership_type FROM memberships m
         JOIN subscriptions s ON s.id=m.subscription_id WHERE m.id=$1 FOR UPDATE OF m`,
      [req.params.id]);
    if (!membership || membership.ownership_type !== 'official') throw new AppError(404, 'Official Store membership not found');
    if (membership.status !== 'pending_invitation') throw new AppError(409, 'This membership is not awaiting an invitation');
    // Same delivery rule as member sharers: the 30 days start when the invite is sent.
    const delivered = await require('../services/membershipService').deliverInvitation(client, membership, membership.title);
    await audit(client, { userId: req.user.id, action: 'official_invitation.sent', entityType: 'membership', entityId: membership.id });
    return delivered;
  });
  res.json(result);
});

// Admin → Listings: delete an Official Store listing that was never sold. Anything with money or
// people attached (payments, seats, members, join requests, access reports, login-detail reads) is
// refused: the admin closes it instead, which keeps every record. Approval history, bookmarks,
// evidence and the encrypted access details of an unsold listing go with it (database cascade).
// Member listings are never deleted here (sellers close their own; admins pause or close them).
exports.deleteListing = asyncHandler(async (req, res) => {
  const deleted = await db.withTransaction(async (c) => {
    const { rows: [listing] } = await c.query('SELECT id,title,ownership_type FROM subscriptions WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!listing) throw new AppError(404, 'Listing not found');
    if (listing.ownership_type !== 'official') {
      throw new AppError(409, "Member listings can't be deleted. Pause or close it instead.", 'MEMBER_LISTING');
    }
    const { rows: [n] } = await c.query(
      `SELECT (SELECT count(*)::int FROM payments WHERE subscription_id=$1) AS payments,
              (SELECT count(*)::int FROM memberships WHERE subscription_id=$1) AS members,
              (SELECT count(*)::int FROM seat_reservations WHERE subscription_id=$1) AS holds,
              (SELECT count(*)::int FROM join_requests WHERE subscription_id=$1) AS requests,
              (SELECT count(*)::int FROM access_incidents WHERE subscription_id=$1) AS incidents,
              (SELECT count(*)::int FROM credential_access_audit WHERE subscription_id=$1) AS reads`, [listing.id]);
    const parts = [[n.payments, 'payment', 'payments'], [n.members, 'member', 'members'], [n.holds, 'seat hold', 'seat holds'],
      [n.requests, 'join request', 'join requests'], [n.incidents, 'access report', 'access reports'], [n.reads, 'login-detail view', 'login-detail views']]
      .filter(([count]) => count > 0).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`);
    if (parts.length) {
      throw new AppError(409, `This listing can't be deleted: it has ${parts.join(', ')}. Close it instead; its history stays.`, 'IN_USE');
    }
    await c.query('DELETE FROM subscriptions WHERE id=$1', [listing.id]);
    await audit(c, { userId: req.user.id, action: 'listing.delete', entityType: 'subscription', entityId: listing.id, details: { title: listing.title } });
    return listing;
  });
  res.json({ deleted: true, id: deleted.id });
});

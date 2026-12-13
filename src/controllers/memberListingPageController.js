const fs = require('fs/promises');
const path = require('path');
const db = require('../config/database');
const C = require('../config/constants');
const { COMMISSION_BPS } = require('../config/constants');
const pricing = require('../services/pricingService');
const trust = require('../services/trustService');
const memberships = require('../services/membershipService');
const { asyncHandler } = require('../utils/errors');
const site = require('../config/site');
const { whatsappDigits } = require('../utils/phone');

// "DM Vendor": the switch is offered only when the sharer's registered phone is one WhatsApp can open.
// Only this yes/no reaches the page, never the number.
async function whatsappReady(userId) {
  const { rows: [u] } = await db.query('SELECT phone FROM users WHERE id=$1', [userId]);
  return Boolean(u && whatsappDigits(u.phone));
}

// Drop-in category icons live at public/images/categories/<category-slug>.svg (or .png/.webp).
// An icon uploaded through the admin catalogue (categories.icon_path) always takes precedence.
const CATEGORY_ICON_DIR = path.join(__dirname, '..', '..', 'public', 'images', 'categories');
const CATEGORY_ICON_EXTENSIONS = ['.svg', '.png', '.webp'];

async function bundledCategoryIcons() {
  try {
    return new Set(await fs.readdir(CATEGORY_ICON_DIR));
  } catch {
    return new Set();
  }
}

function categoryIconFor(category, bundled) {
  if (category.icon_path) return category.icon_path;
  const file = CATEGORY_ICON_EXTENSIONS.map((ext) => `${category.slug}${ext}`).find((name) => bundled.has(name));
  return file ? `/images/categories/${file}` : null;
}

// "Explore subs": every published listing, filterable by the admin-managed categories.
// Listings themselves load client-side from GET /api/subscriptions.
exports.catalog = asyncHandler(async (req, res) => {
  const [{ rows }, bundled] = await Promise.all([
    db.query(`SELECT id,name,slug,icon_path FROM categories WHERE status='active' ORDER BY name`),
    bundledCategoryIcons(),
  ]);
  const categories = rows.map((category) => ({ ...category, icon: categoryIconFor(category, bundled) }));
  res.set('Cache-Control', 'private, no-store');
  res.render('pages/explore', {
    title: 'SplitRush | Explore subs',
    pageCss: ['dashboard'],
    user: req.user,
    categories,
  });
});

// A joined seat's card, decided on the server from the database clock:
//   waiting  paid, access not delivered yet (invite pending)
//   active   delivered and inside its period: access can be fetched (the API re-checks everything)
//   expired  delivered and its period is over (even before the expiry job has run): access locked
//   other    refunded, cancelled, left, or a case is open (status shown, no access controls)
function joinedCardState(m) {
  if (m.status === 'pending_invitation') return 'waiting';
  if (m.delivered_at && ['active', 'expired', 'closed'].includes(m.status) && m.period_over) return 'expired';
  if (m.status === 'active' && m.delivered_at && !m.period_over) return 'active';
  return 'other';
}

// Support contact for the cards. WhatsApp only when SUPPORT_WHATSAPP_NUMBER is set to a valid
// international number (digits, e.g. 2348012345678); otherwise SUPPORT_EMAIL, otherwise the Contact page.
function supportContact() {
  // From src/config/site.js: no address is shown unless SUPPORT_EMAIL is set (the Contact page is the fallback).
  return { whatsapp: site.whatsappNumber(), email: site.supportEmail() };
}

// "My subs": everything the user has created, joined or bookmarked, plus payout totals. Read-only;
// actions link to the existing pages (My shared plans, the subscription page, Earnings) or use the
// existing bookmark API. Seats, prices and money all come from the database.
exports.mySubs = asyncHandler(async (req, res) => {
  const uid = req.user.id;
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  const [created, joinedRows, joinedExtra, bookmarks, [totals]] = await Promise.all([
    q(`SELECT s.id, s.title, s.plan_price, s.original_price, s.billing_period, s.total_seats, s.status, s.approval_status,
              s.paused_reason, p.name AS plan_name, sv.name AS service_name, sv.logo_path,
              (SELECT count(*)::int FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($2)) AS filled,
              (SELECT count(*)::int FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($3)) AS held,
              (SELECT COALESCE(sum(f.owner_amount),0)::bigint FROM protected_funds f JOIN memberships m ON m.id=f.membership_id
                WHERE m.subscription_id=s.id AND f.status IN ('protected','partially_refunded','refund_pending','disputed','on_hold')) AS on_hold,
              (SELECT min(f.release_eligible_at) FROM protected_funds f JOIN memberships m ON m.id=f.membership_id
                WHERE m.subscription_id=s.id AND m.delivered_at IS NOT NULL AND f.status IN ('protected','partially_refunded')) AS next_release,
              EXISTS (SELECT 1 FROM listing_bookmarks b WHERE b.subscription_id=s.id AND b.user_id=$1) AS bookmarked
         FROM subscriptions s JOIN services sv ON sv.id=s.service_id LEFT JOIN subscription_plans p ON p.id=s.plan_id
        WHERE s.owner_id=$1 AND s.status<>'archived' ORDER BY s.created_at DESC`, [uid, C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION]),
    memberships.listForUser(uid),
    // Card data for joined seats. Period state is decided HERE from end_date vs the database clock
    // (never the browser's): period_over / seconds_left. No login details or invite links are read:
    // the card fetches those on demand from GET /api/memberships/:id/credentials, which re-checks
    // ownership, payment, delivery and end_date on every request.
    q(`SELECT m.id, s.plan_price, s.original_price, s.billing_period, s.status AS listing_status, s.approval_status, s.id AS listing_id,
              p.name AS plan_name, pay.amount AS paid_amount, pay.verified_at AS paid_at,
              CASE WHEN s.ownership_type='official' THEN 'SplitRush' ELSE split_part(u.full_name,' ',1) END AS host_name,
              EXISTS (SELECT 1 FROM listing_bookmarks b WHERE b.subscription_id=s.id AND b.user_id=$1) AS bookmarked,
              s.access_instructions, s.description AS listing_notes, p.restrictions AS plan_restrictions, sv.sharing_rules,
              sv.status AS service_status, sv.eligibility_status,
              (m.end_date <= now()) AS period_over,
              GREATEST(0, floor(extract(epoch FROM (m.end_date - now()))))::bigint AS seconds_left,
              now() AS server_now
         FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id JOIN services sv ON sv.id=s.service_id
         LEFT JOIN subscription_plans p ON p.id=s.plan_id
         LEFT JOIN users u ON u.id=s.owner_id LEFT JOIN payments pay ON pay.id=m.payment_id
        WHERE m.user_id=$1`, [uid]),
    q(`SELECT s.id, s.title, s.plan_price, s.original_price, s.billing_period, s.total_seats, sv.name AS service_name, sv.logo_path,
              p.name AS plan_name,
              (SELECT count(*)::int FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($2))
                + (SELECT count(*)::int FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($3)) AS taken
         FROM listing_bookmarks b JOIN subscriptions s ON s.id=b.subscription_id JOIN services sv ON sv.id=s.service_id
         LEFT JOIN subscription_plans p ON p.id=s.plan_id
        WHERE b.user_id=$1 AND s.status='active' AND s.approval_status='approved'
          AND sv.status='active' AND sv.eligibility_status='approved' ORDER BY b.created_at DESC`, [uid, C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION]),
    q(`SELECT COALESCE(sum(owner_amount) FILTER (WHERE status IN ('protected','partially_refunded','refund_pending','disputed','on_hold')),0)::bigint AS pending,
              COALESCE(sum(owner_amount) FILTER (WHERE status IN ('eligible','released')),0)::bigint AS paid_out
         FROM protected_funds WHERE owner_id=$1`, [uid]),
  ]);
  const extra = Object.fromEntries(joinedExtra.map((row) => [row.id, row]));
  const joined = joinedRows.filter((m) => m.as_joiner).map((m) => {
    const row = { ...m, ...extra[m.id] };
    return { ...row, card_state: joinedCardState(row) };
  });
  const serverNow = joinedExtra[0] ? new Date(joinedExtra[0].server_now) : new Date();
  res.set('Cache-Control', 'private, no-store');
  res.render('pages/my-subs', {
    title: 'SplitRush | My subs',
    pageCss: ['dashboard'],
    user: req.user,
    created, joined, bookmarks,
    totals: { pending: Number(totals.pending), paidOut: Number(totals.paid_out) },
    serverNow: serverNow.toISOString(),
    support: supportContact(),
  });
});

// Share flow (5-step wizard). The catalogue, plan limits and price rules come from the database and
// settings; the browser only uses them for guidance. POST /api/subscriptions re-checks everything.
exports.share = asyncHandler(async (req, res) => {
  const [{ rows: services }, { rows: plans }, profit, limits, openListings, canWhatsapp] = await Promise.all([
    db.query(
      `SELECT id,name,category_id,logo_path,invitation_sharing_allowed,credential_sharing_allowed,invite_link_sharing_allowed
         FROM services WHERE status='active' AND eligibility_status='approved' ORDER BY name`),
    db.query(
      `SELECT p.id,p.service_id,p.name,p.description,p.billing_period,p.duration_days,
              p.max_member_seats,p.sharing_methods,p.restrictions,p.original_price,p.region
         FROM subscription_plans p JOIN services s ON s.id=p.service_id
        WHERE p.status='active' AND s.status='active' AND s.eligibility_status='approved'
        ORDER BY p.name`),
    pricing.profitLimits(),
    trust.getLimits(db, req.user.id),
    trust.openListingCount(db, req.user.id),
    whatsappReady(req.user.id),
  ]);
  // How many more listings this sharer may open now (null = no limit). The server checks again on POST.
  const listingAllowance = Number.isFinite(limits.listingCap) ? Math.max(0, limits.listingCap - openListings) : null;
  res.set('Cache-Control', 'private, no-store');
  res.render('pages/listing-submit', {
    title: 'Share a subscription | SplitRush',
    pageCss: ['dashboard', 'share'],
    user: req.user,
    services,
    plans,
    // Prices are never worked out in the browser: the wizard asks GET /api/plans/:id/pricing.
    shareConfig: {
      feeBps: COMMISSION_BPS, listingAllowance, whatsappReady: canWhatsapp, listingCap: Number.isFinite(limits.listingCap) ? limits.listingCap : null,
      profit: { minPercent: profit.minBps / 100, maxPercent: profit.maxBps / 100, defaultPercent: profit.defaultBps / 100 },
    },
  });
});

// Members are shown to a sharer as "First L." (first name + last initial), never the full name.
const MEMBER_NAME_SQL = `trim(COALESCE(NULLIF(u.first_name,''), split_part(u.full_name,' ',1))
              || COALESCE(' ' || left(NULLIF(u.last_name,''),1) || '.', '')) AS member_name,
              u.id AS member_user_id`;   // only for the avatar (partials/avatar.ejs); never printed

// The sharer's to-do list, most urgent first: invites to send, problems to fix, cases to answer,
// join requests to review.
function needsActionFor(listings, requests, members) {
  const title = Object.fromEntries(listings.map((l) => [l.id, l.service_name + (l.plan_name ? ` · ${l.plan_name}` : '')]));
  const method = Object.fromEntries(listings.map((l) => [l.id, l.sharing_method]));
  const items = [];
  members.forEach((m) => {
    if (m.open_case && m.open_case.status === 'awaiting_sharer') {
      items.push({ kind: 'case', due: m.open_case.response_deadline, text: `Answer the SplitRush case about ${m.member_name}`, listing: title[m.subscription_id], caseId: m.open_case.id });
    } else if (m.problem) {
      items.push({ kind: 'problem', due: m.problem.fix_deadline, text: `Fix access for ${m.member_name}`, listing: title[m.subscription_id], membershipId: m.id });
    } else if (m.status === 'pending_invitation' && method[m.subscription_id] === 'invitation') {
      items.push({ kind: 'deliver', due: m.invitation_deadline, text: `Invite ${m.member_name}`, listing: title[m.subscription_id], membershipId: m.id });
    }
  });
  requests.forEach((r) => items.push({ kind: 'request', due: r.sharer_deadline, text: `Review ${r.member_name}'s join request`, listing: title[r.subscription_id] }));
  return items.sort((a, b) => new Date(a.due) - new Date(b.due));
}

// "My shared plans": the sharer's listings with seats, pending join requests and members.
exports.mine = asyncHandler(async (req, res) => {
  const [{ rows: listings }, { rows: requests }, { rows: members }] = await Promise.all([
    db.query(
      `SELECT s.id,s.title,s.description,s.plan_price,s.original_price,s.total_seats,s.status,s.approval_status,
              s.approval_mode,s.sharing_method,s.billing_period,s.is_featured,s.paused_reason,s.plan_id,s.service_id,
              s.member_whatsapp_enabled,
              s.pricing_model,s.pricing_review_required,s.profit_bps,s.original_cost,s.gross_profit,s.profit_fee_bps,
              s.profit_fee_per_seat,s.profit_fee_total,s.net_profit,s.selling_price,s.sellable_seats,
              p.name AS plan_name,sv.name AS service_name,sv.logo_path,
              (SELECT count(*)::int FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($2)) AS filled,
              (SELECT count(*)::int FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($3)) AS held,
              EXISTS (SELECT 1 FROM subscription_credentials c WHERE c.subscription_id=s.id) AS has_credentials,
              (SELECT h.feedback FROM listing_approval_history h WHERE h.subscription_id=s.id ORDER BY h.created_at DESC LIMIT 1) AS latest_feedback
         FROM subscriptions s JOIN services sv ON sv.id=s.service_id
         LEFT JOIN subscription_plans p ON p.id=s.plan_id
        WHERE s.owner_id=$1 AND s.status<>'archived' ORDER BY s.created_at DESC`,
      [req.user.id, C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION]),
    db.query(
      `SELECT jr.id,jr.subscription_id,jr.sharer_deadline,
              ${MEMBER_NAME_SQL}
         FROM join_requests jr JOIN subscriptions s ON s.id=jr.subscription_id JOIN users u ON u.id=jr.user_id
        WHERE s.owner_id=$1 AND jr.status='pending' AND jr.sharer_deadline>now()
        ORDER BY jr.sharer_deadline`,
      [req.user.id]),
    // The invite email is the one the joiner chose at checkout. Shown only to this listing's owner,
    // only for paid live memberships on invitation listings: it is who the sharer has to invite.
    db.query(
      `SELECT m.id,m.subscription_id,m.status,m.fulfilment_status,m.invitation_deadline,m.end_date,m.delivered_at,
              m.access_confirmed_at,m.confirmed_by,
              ${MEMBER_NAME_SQL},
              CASE WHEN s.sharing_method='invitation' THEN COALESCE(m.invite_email, u.email) END AS invite_email,
              (SELECT row_to_json(i) FROM (SELECT ai.id, ai.reason, ai.description, ai.reported_at, ai.fix_deadline, ai.joiner_choice,
                        ai.sharer_note, ai.started_at
                   FROM access_interruptions ai WHERE ai.membership_id=m.id AND ai.restored_at IS NULL
                    AND ai.joiner_choice IS DISTINCT FROM 'leave' ORDER BY ai.reported_at DESC LIMIT 1) i) AS problem,
              (SELECT row_to_json(d) FROM (SELECT dd.id, dd.status, dd.response_deadline FROM disputes dd
                  WHERE dd.membership_id=m.id AND dd.status=ANY($3) ORDER BY dd.opened_at DESC LIMIT 1) d) AS open_case
         FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id JOIN users u ON u.id=m.user_id
        WHERE s.owner_id=$1 AND m.status=ANY($2)
        ORDER BY m.created_at`,
      [req.user.id, C.LIVE_MEMBERSHIP, C.OPEN_DISPUTE]),
  ]);
  const byListing = (rows) => rows.reduce((map, row) => {
    (map[row.subscription_id] = map[row.subscription_id] || []).push(row);
    return map;
  }, {});
  const requestsBy = byListing(requests);
  const membersBy = byListing(members);
  res.set('Cache-Control', 'private, no-store');
  res.render('pages/my-listings', {
    title: 'My shared plans | SplitRush',
    pageCss: ['dashboard', 'share'],
    user: req.user,
    listings: listings.map((listing) => ({
      ...listing,
      requests: requestsBy[listing.id] || [],
      members: membersBy[listing.id] || [],
      pricing: pricing.listingPricingSummary(listing),
    })),
    needsAction: needsActionFor(listings, requests, members),
    profitLimits: await pricing.profitLimits(),
    whatsappReady: await whatsappReady(req.user.id),
  });
});

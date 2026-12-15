// Admin dashboard and actions. Every state-changing action is written to the audit log.
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { setSetting, getAll, RULES } = require('../config/settings');
const C = require('../config/constants');
const disputes = require('../services/disputeService');
const trust = require('../services/trustService');

exports.dashboard = asyncHandler(async (req, res) => {
  const { rows: [m] } = await db.query(
    `SELECT
      (SELECT count(*) FROM users) AS total_users,
      (SELECT count(DISTINCT owner_id) FROM subscriptions) AS sharers,
      (SELECT count(DISTINCT user_id) FROM memberships) AS joiners,
      (SELECT count(*) FROM subscriptions WHERE status = 'active') AS active_listings,
      (SELECT count(*) FROM memberships WHERE status = 'active') AS active_memberships,
      (SELECT count(*) FROM payments WHERE status IN ('successful','partially_refunded')) AS completed_payments,
      (SELECT count(*) FROM payments WHERE status IN ('initialized','pending')) AS pending_payments,
      (SELECT count(*) FROM disputes WHERE status = ANY($1)) AS open_disputes,
      (SELECT count(*) FROM disputes WHERE status = 'under_review') AS disputes_awaiting_review,
      (SELECT count(*) FROM refunds WHERE status = 'pending_admin') AS pending_refunds,
      (SELECT COALESCE(sum(owner_amount),0) FROM protected_funds WHERE status IN ('protected','disputed','refund_pending','partially_refunded','on_hold')) AS protected_funds,
      (SELECT COALESCE(sum(owner_amount),0) FROM protected_funds WHERE status = 'eligible') AS eligible_earnings,
      (SELECT count(*) FROM wallet_withdrawals WHERE provider = 'manual' AND status = 'requested') AS pending_payouts,
      (SELECT count(*) FROM payments WHERE needs_manual_review) AS manual_reconciliation_queue,
      (SELECT count(*) FROM risk_flags WHERE status = 'open') AS open_risk_flags`, [C.OPEN_DISPUTE]);
  res.json(m);
});

exports.listDisputes = asyncHandler(async (req, res) => res.json(await disputes.listForAdmin(req.query.status)));
exports.reviewDispute = asyncHandler(async (req, res) => res.json(await disputes.review(req.user.id, req.params.id)));
exports.decideDispute = asyncHandler(async (req, res) =>
  res.json(await disputes.decide({ adminId: req.user.id, disputeId: req.params.id, decision: req.body.decision, reason: req.body.reason })));
exports.reopenDispute = asyncHandler(async (req, res) => res.json(await disputes.reopen(req.user.id, req.params.id, req.body.reason)));

exports.createService = asyncHandler(async (req, res) => {
  const { rows: [s] } = await db.query('INSERT INTO services(name, sharing_rules) VALUES ($1,$2) RETURNING *', [req.body.name, req.body.sharingRules || null]);
  await audit(db, { userId: req.user.id, action: 'service.create', entityType: 'service', entityId: s.id });
  res.status(201).json(s); // starts as not_reviewed, so it cannot be listed yet
});

// Records the provider-terms review. ALL four answers must be true to approve (a "maybe" is a no).
exports.reviewService = asyncHandler(async (req, res) => {
  const b = req.body;
  const approved = b.sharingAllowed && b.unrelatedUsersAllowed && b.commercialAllowed
    && (b.invitationsSupported || b.credentialSharingAllowed || b.inviteLinksAllowed);
  await db.withTransaction(async (c) => {
    const { rows: [service] } = await c.query('SELECT id FROM services WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!service) throw new AppError(404, 'Service not found');
    await c.query(
      `INSERT INTO service_reviews(service_id, plan_tier, terms_url, clause_reference, sharing_allowed, unrelated_users_allowed, commercial_allowed, invitations_supported, credential_sharing_allowed, invite_links_allowed, reviewer_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [req.params.id, b.planTier, b.termsUrl, b.clauseReference, b.sharingAllowed, b.unrelatedUsersAllowed, b.commercialAllowed, b.invitationsSupported, b.credentialSharingAllowed, Boolean(b.inviteLinksAllowed), req.user.id]);
    await c.query(
      `UPDATE services SET eligibility_status=$2,invitation_sharing_allowed=$3,
              credential_sharing_allowed=$4,invite_link_sharing_allowed=$5,updated_at=now() WHERE id=$1`,
      [req.params.id, approved ? 'approved' : 'rejected', b.invitationsSupported, b.credentialSharingAllowed, Boolean(b.inviteLinksAllowed)]);
    await audit(c, { userId: req.user.id, action: 'service.review', entityType: 'service', entityId: req.params.id, details: { approved, invitationsSupported: b.invitationsSupported, credentialSharingAllowed: b.credentialSharingAllowed, inviteLinksAllowed: Boolean(b.inviteLinksAllowed) } });
  });
  res.json({ id: req.params.id, eligibility_status: approved ? 'approved' : 'rejected' });
});

// Kill switch: suspended services accept no new memberships or renewals.
exports.suspendService = asyncHandler(async (req, res) => {
  await db.withTransaction(async (c) => {
    const r = await c.query(`UPDATE services SET eligibility_status = 'suspended', status = 'inactive', updated_at = now() WHERE id = $1`, [req.params.id]);
    if (!r.rowCount) throw new AppError(404, 'Service not found');
    await audit(c, { userId: req.user.id, action: 'service.suspend', entityType: 'service', entityId: req.params.id, details: { reason: req.body.reason } });
  });
  res.json({ id: req.params.id, eligibility_status: 'suspended' });
});

exports.verifySharer = asyncHandler(async (req, res) => {
  const b = req.body;
  await db.withTransaction(async (c) => {
    const r = await c.query(
      `UPDATE owner_profiles SET verification_status = $2, kyc_reference = COALESCE($3, kyc_reference),
              payout_account_reference = COALESCE($4, payout_account_reference),
              payout_account_changed_at = CASE WHEN $4::text IS NOT NULL AND $4 IS DISTINCT FROM payout_account_reference THEN now() ELSE payout_account_changed_at END,
              updated_at = now() WHERE user_id = $1`, [req.params.id, b.status, b.kycReference, b.payoutAccountReference]);
    if (!r.rowCount) throw new AppError(404, 'Sharer not found');
    if (b.status === 'verified') {
      await c.query(
        `UPDATE subscriptions s SET status='active',updated_at=now()
           FROM services sv
          WHERE s.service_id=sv.id AND s.owner_id=$1 AND s.status='pending_review'
            AND s.approval_status='approved' AND sv.status='active' AND sv.eligibility_status='approved'
            AND EXISTS (SELECT 1 FROM users u WHERE u.id=s.owner_id AND u.account_status='active')`,
        [req.params.id]);
    }
    await audit(c, { userId: req.user.id, action: 'sharer.verify', entityType: 'user', entityId: req.params.id, details: { status: b.status } });
  });
  res.json({ id: req.params.id, verification_status: b.status });
});

exports.overrideTier = asyncHandler(async (req, res) => {
  const tier = await db.withTransaction(async (c) => {
    const r = await c.query('UPDATE owner_profiles SET tier_override = $2 WHERE user_id = $1', [req.params.id, req.body.tier]);
    if (!r.rowCount) throw new AppError(404, 'Sharer not found');
    await audit(c, { userId: req.user.id, action: 'tier.override', entityType: 'user', entityId: req.params.id, details: req.body });
    return trust.refreshTier(c, req.params.id);
  });
  res.json({ id: req.params.id, tier });
});

exports.updateSettings = asyncHandler(async (req, res) => {
  // Only known settings, each inside its allowed range (profit stays inside the agreed 15%-25%).
  for (const [key, value] of Object.entries(req.body)) {
    const rule = RULES[key];
    if (!rule) throw new AppError(422, `Unknown setting: ${key}`);
    if (!Number.isFinite(value) || (rule.integer && !Number.isInteger(value)) || value < rule.min || value > rule.max) {
      throw new AppError(422, `${key} must be ${rule.integer ? 'a whole number ' : ''}between ${rule.min} and ${rule.max}`);
    }
  }
  const next = { ...(await getAll()), ...req.body };
  if (next.profit_min_bps > next.profit_max_bps) throw new AppError(422, 'The lowest profit cannot be above the highest profit');
  if (next.profit_default_bps < next.profit_min_bps || next.profit_default_bps > next.profit_max_bps) {
    throw new AppError(422, 'The starting profit must be between the lowest and highest profit');
  }
  if (next.min_listing_price > next.max_listing_price) throw new AppError(422, 'The lowest seat price cannot be above the highest seat price');
  for (const [k, v] of Object.entries(req.body)) {
    await setSetting(k, v, req.user.id);
    await audit(db, { userId: req.user.id, action: 'setting.update', entityType: 'setting', entityId: k, details: { value: v } });
  }
  res.json({ updated: Object.keys(req.body) });
});

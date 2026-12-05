// Admin oversight pages: Access monitor, Cases (list + detail) and Money (holds, releases,
// withdrawals, refunds, debts). Read-only queries here; actions post to /api/admin/* (adminRoutes).
const db = require('../config/database');
const C = require('../config/constants');
const { asyncHandler, AppError } = require('../utils/errors');
const disputes = require('../services/disputeService');

const NAME = (alias) => `trim(COALESCE(NULLIF(${alias}.first_name,''), split_part(${alias}.full_name,' ',1)) || COALESCE(' ' || left(NULLIF(${alias}.last_name,''),1) || '.', ''))`;
const HEADINGS = { access: 'Access monitor', cases: 'Cases', money: 'Payouts & refunds', 'payout-reviews': 'Payout account reviews' };
const shell = (res, view, activePage, user, data) => res.render(`admin/${view}`, {
  title: `Admin | ${HEADINGS[activePage]} | SplitRush`, heading: HEADINGS[activePage], activePage, user, ...data,
});

exports.access = asyncHandler(async (req, res) => {
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const [overdue, waiting, unconfirmed, problems, incidents, autoConfirmed] = await Promise.all([
    q(`SELECT m.id, m.invitation_deadline, m.created_at, m.invite_email, s.title, sv.name AS service_name, ${NAME('j')} AS joiner, ${NAME('o')} AS sharer, o.id AS sharer_id
         FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id JOIN services sv ON sv.id=s.service_id
         JOIN users j ON j.id=m.user_id LEFT JOIN users o ON o.id=m.sharer_id
        WHERE m.status='pending_invitation' AND m.invitation_deadline < now() ORDER BY m.invitation_deadline LIMIT 100`),
    q(`SELECT m.id, m.invitation_deadline, sv.name AS service_name, ${NAME('j')} AS joiner, ${NAME('o')} AS sharer
         FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id JOIN services sv ON sv.id=s.service_id
         JOIN users j ON j.id=m.user_id LEFT JOIN users o ON o.id=m.sharer_id
        WHERE m.status='pending_invitation' AND m.invitation_deadline >= now() ORDER BY m.invitation_deadline LIMIT 100`),
    q(`SELECT m.id, m.delivered_at, sv.name AS service_name, ${NAME('j')} AS joiner, ${NAME('o')} AS sharer
         FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id JOIN services sv ON sv.id=s.service_id
         JOIN users j ON j.id=m.user_id LEFT JOIN users o ON o.id=m.sharer_id
        WHERE m.status='active' AND m.delivered_at IS NOT NULL AND m.access_confirmed_at IS NULL ORDER BY m.delivered_at LIMIT 100`),
    q(`SELECT i.id, i.reason, i.description, i.reported_at, i.fix_deadline, i.joiner_choice, i.sharer_note, i.incident_id,
              m.id AS membership_id, sv.name AS service_name, ${NAME('j')} AS joiner, ${NAME('o')} AS sharer, o.id AS sharer_id
         FROM access_interruptions i JOIN memberships m ON m.id=i.membership_id JOIN subscriptions s ON s.id=m.subscription_id
         JOIN services sv ON sv.id=s.service_id JOIN users j ON j.id=m.user_id LEFT JOIN users o ON o.id=m.sharer_id
        WHERE i.restored_at IS NULL AND i.joiner_choice IS DISTINCT FROM 'leave' AND i.escalated_dispute_id IS NULL
        ORDER BY i.fix_deadline NULLS LAST LIMIT 100`),
    q(`SELECT a.id, a.opened_at, s.id AS subscription_id, s.title, s.status AS listing_status, s.paused_reason, sv.name AS service_name,
              ${NAME('o')} AS sharer, o.id AS sharer_id,
              (SELECT count(DISTINCT i.membership_id)::int FROM access_interruptions i WHERE i.incident_id=a.id) AS members_affected
         FROM access_incidents a JOIN subscriptions s ON s.id=a.subscription_id JOIN services sv ON sv.id=s.service_id
         LEFT JOIN users o ON o.id=s.owner_id WHERE a.status='open' ORDER BY a.opened_at`),
    q(`SELECT count(*)::int AS n FROM memberships WHERE confirmed_by='timeout' AND access_confirmed_at > now() - interval '7 days'`),
  ]);
  shell(res, 'access', 'access', req.user, { overdue, waiting, unconfirmed, problems, incidents, autoConfirmed: autoConfirmed[0].n });
});

exports.cases = asyncHandler(async (req, res) => {
  const filter = ['open', 'decided', 'late', 'all'].includes(req.query.filter) ? req.query.filter : 'open';
  const where = {
    open: 'd.status = ANY($1)', decided: `d.status IN ('decided','closed')`, late: `d.status = 'late_rejected'`, all: 'true',
  }[filter];
  const { rows: list } = await db.query(
    `SELECT d.id, d.status, d.reason, d.tier, d.opened_at, d.response_deadline, d.is_late_dispute, p.amount, sv.name AS service_name,
            ${NAME('j')} AS joiner, ${NAME('o')} AS sharer,
            (SELECT count(*)::int FROM refunds r WHERE r.dispute_id=d.id AND r.status='pending_admin') AS refunds_awaiting
       FROM disputes d JOIN payments p ON p.id=d.payment_id JOIN memberships m ON m.id=d.membership_id
       JOIN subscriptions s ON s.id=m.subscription_id JOIN services sv ON sv.id=s.service_id
       JOIN users j ON j.id=d.joiner_id LEFT JOIN users o ON o.id=d.sharer_id
      WHERE ${where} ORDER BY d.opened_at DESC LIMIT 150`, filter === 'open' ? [C.OPEN_DISPUTE] : []);
  shell(res, 'cases', 'cases', req.user, { list, filter });
});

exports.caseDetail = asyncHandler(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new AppError(404, 'Case not found');
  const detail = await disputes.getDetail(req.user, req.params.id);   // admin: includes suggested refund, funds, events
  const d = detail.dispute;
  const { rows: [ctx] } = await db.query(
    `SELECT m.id AS membership_id, m.status AS membership_status, m.delivered_at, m.access_confirmed_at, m.confirmed_by, m.start_date, m.end_date,
            m.invite_email, s.id AS subscription_id, s.title, s.sharing_method, s.status AS listing_status, sv.name AS service_name,
            ${NAME('j')} AS joiner, j.email AS joiner_email, ${NAME('o')} AS sharer, o.email AS sharer_email,
            op.trust_tier, (SELECT count(*)::int FROM sharer_strikes st WHERE st.owner_id=d.sharer_id AND st.expires_at > now()) AS active_strikes,
            p.amount, p.payment_method, p.flutterwave_reference
       FROM disputes d JOIN memberships m ON m.id=d.membership_id JOIN subscriptions s ON s.id=m.subscription_id
       JOIN services sv ON sv.id=s.service_id JOIN users j ON j.id=d.joiner_id LEFT JOIN users o ON o.id=d.sharer_id
       LEFT JOIN owner_profiles op ON op.user_id=d.sharer_id JOIN payments p ON p.id=d.payment_id WHERE d.id=$1`, [d.id]);
  const { rows: refunds } = await db.query(
    'SELECT id, amount, status, reason, created_at, credited_at FROM refunds WHERE dispute_id=$1 OR (membership_id=$2 AND dispute_id IS NULL) ORDER BY created_at DESC',
    [d.id, ctx.membership_id]);
  const { rows: [lastDecision] } = await db.query('SELECT admin_id FROM dispute_decisions WHERE dispute_id=$1 ORDER BY created_at DESC LIMIT 1', [d.id]);
  shell(res, 'case', 'cases', req.user, { detail, ctx, refunds, openStatuses: C.OPEN_DISPUTE, sameAdminAsLastDecision: Boolean(lastDecision && lastDecision.admin_id === req.user.id) });
});

exports.money = asyncHandler(async (req, res) => {
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const [[tiles], releasing, held, withdrawals, refunds, debts] = await Promise.all([
    q(`SELECT
         (SELECT COALESCE(sum(owner_amount),0) FROM protected_funds WHERE owner_id IS NOT NULL AND status IN ('protected','partially_refunded','refund_pending')) AS on_hold,
         (SELECT COALESCE(sum(f.owner_amount),0) FROM protected_funds f JOIN memberships m ON m.id=f.membership_id
            WHERE f.status IN ('protected','partially_refunded') AND m.delivered_at IS NOT NULL AND f.release_eligible_at <= now() + interval '7 days') AS releasing_7d,
         (SELECT COALESCE(sum(owner_amount),0) FROM protected_funds WHERE status IN ('disputed','on_hold')) AS frozen,
         (SELECT COALESCE(sum(amount),0) FROM wallet_withdrawals WHERE status='pending' AND requires_review AND review_decision IS NULL) AS w_review,
         (SELECT COALESCE(sum(amount),0) FROM wallet_withdrawals WHERE status IN ('pending','processing') AND NOT (requires_review AND review_decision IS NULL)) AS w_inflight,
         (SELECT count(*)::int FROM wallet_withdrawals WHERE status IN ('pending','processing') AND created_at < now() - interval '2 hours') AS w_slow,
         (SELECT count(*)::int FROM refunds WHERE status='pending_admin') AS r_pending,
         (SELECT COALESCE(sum(amount - recovered_amount),0) FROM sharer_debts WHERE status IN ('open','pending')) AS debts`),
    q(`SELECT f.id, f.owner_amount, f.release_eligible_at, f.period_end, f.status, sv.name AS service_name, ${NAME('o')} AS sharer, ${NAME('j')} AS joiner
         FROM protected_funds f JOIN memberships m ON m.id=f.membership_id JOIN subscriptions s ON s.id=m.subscription_id
         JOIN services sv ON sv.id=s.service_id JOIN users o ON o.id=f.owner_id JOIN users j ON j.id=m.user_id
        WHERE f.status IN ('protected','partially_refunded') AND m.delivered_at IS NOT NULL ORDER BY f.release_eligible_at LIMIT 100`),
    q(`SELECT f.id, f.owner_amount, f.release_eligible_at, f.status, f.hold_reason, f.held_at, sv.name AS service_name, ${NAME('o')} AS sharer
         FROM protected_funds f JOIN memberships m ON m.id=f.membership_id JOIN subscriptions s ON s.id=m.subscription_id
         JOIN services sv ON sv.id=s.service_id JOIN users o ON o.id=f.owner_id
        WHERE f.status IN ('on_hold','disputed') ORDER BY f.held_at NULLS LAST, f.release_eligible_at LIMIT 100`),
    // Withdrawals (design/WITHDRAWALS.md §5.7): large ones waiting for a decision first, then anything
    // still in progress, then the last 14 days. Paystack is never called from this page.
    q(`SELECT w.id, w.user_id, w.amount, w.fee, w.net_amount, w.status, w.source, w.provider, w.paystack_status, w.requires_review,
              w.review_decision, w.initiation_uncertain, w.attempt_count, w.next_attempt_at, w.created_at, w.reviewed_at, w.review_note,
              w.failure_reason, w.reference, w.completed_at,
              (w.status = 'pending' AND w.requires_review AND w.review_decision IS NULL) AS awaiting_review,
              a.bank_name, a.account_last4 AS last4, a.account_name, ${NAME('u')} AS member, u.full_name, u.legal_name,
              (SELECT count(*)::int FROM wallet_withdrawals x WHERE x.user_id=w.user_id AND x.status='successful') AS past_paid
         FROM wallet_withdrawals w JOIN withdrawal_accounts a ON a.id=w.withdrawal_account_id JOIN users u ON u.id=w.user_id
        WHERE w.status IN ('pending','processing') OR w.created_at > now() - interval '14 days'
        ORDER BY CASE WHEN w.status = 'pending' AND w.requires_review AND w.review_decision IS NULL THEN 0
                      WHEN w.status IN ('pending','processing') THEN 1 ELSE 2 END, w.created_at DESC LIMIT 150`),
    q(`SELECT r.id, r.amount, r.status, r.reason, r.created_at, r.credited_at, r.dispute_id, ${NAME('u')} AS member, sv.name AS service_name
         FROM refunds r JOIN payments p ON p.id=r.payment_id JOIN users u ON u.id=p.user_id
         JOIN subscriptions s ON s.id=p.subscription_id JOIN services sv ON sv.id=s.service_id
        WHERE r.status IN ('pending_admin','approved') OR r.created_at > now() - interval '14 days'
        ORDER BY CASE r.status WHEN 'pending_admin' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, r.created_at DESC LIMIT 100`),
    q(`SELECT d.id, d.amount, d.recovered_amount, d.status, d.reason, d.created_at, ${NAME('o')} AS sharer
         FROM sharer_debts d JOIN users o ON o.id=d.owner_id WHERE d.status IN ('open','pending') OR d.created_at > now() - interval '30 days'
        ORDER BY d.created_at DESC LIMIT 100`),
  ]);
  const heldTransfers = await require('../services/heldTransferService').listHeld();
  const payoutReviewCount = (await require('../services/payoutAccountService').pendingReview()).length;
  shell(res, 'money', 'money', req.user, { tiles, releasing, held, withdrawals, refunds, debts, heldTransfers, payoutReviewCount, payoutsEnabled: process.env.PAYOUTS_ENABLED === 'true' });
});

// Payout account reviews (design/WITHDRAWALS.md §4D.5): oldest first, masked numbers and emails.
exports.payoutReviews = asyncHandler(async (req, res) => {
  const svc = require('../services/payoutAccountService');
  shell(res, 'payout-reviews', 'payout-reviews', req.user, { accounts: await svc.pendingReview(), reasons: svc.REJECT_REASONS });
});

const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');
const { audit } = require('../utils/audit');
const emailChanges = require('../utils/emailChanges');

exports.listMembers = asyncHandler(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim();
  const params = [];
  const where = [];
  if (search) {
    params.push(`%${search}%`);
    where.push(`(u.full_name ILIKE $${params.length} OR u.email ILIKE $${params.length} OR u.username ILIKE $${params.length})`);
  }
  if (status) {
    params.push(status);
    where.push(`u.account_status = $${params.length}`);
  }
  params.push(200);
  const { rows } = await db.query(
    `SELECT u.id,u.full_name,u.email,u.username,u.account_status,u.email_verified,
            u.suspension_reason,u.created_at,op.verification_status,op.trust_tier,
            count(DISTINCT s.id)::int AS listing_count,
            count(DISTINCT m.id)::int AS membership_count
       FROM users u LEFT JOIN owner_profiles op ON op.user_id=u.id
       LEFT JOIN subscriptions s ON s.owner_id=u.id
       LEFT JOIN memberships m ON m.user_id=u.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY u.id,op.verification_status,op.trust_tier
      ORDER BY u.created_at DESC LIMIT $${params.length}`,
    params);
  res.json(rows);
});

exports.updateMemberStatus = asyncHandler(async (req, res) => {
  const { action, reason } = req.body;
  if (req.params.id === req.user.id) throw new AppError(409, 'You cannot change your own admin account status');
  if (action === 'suspend' && !reason?.trim()) throw new AppError(422, 'Enter a reason for suspending this member');
  const member = await db.withTransaction(async (c) => {
    const { rows: [changed] } = await c.query(
      `UPDATE users SET account_status=$2,suspension_reason=$3,suspended_by=$4,
              token_version=token_version+1,updated_at=now()
        WHERE id=$1 AND role='user' RETURNING id,email,account_status,suspension_reason`,
      [req.params.id, action === 'suspend' ? 'suspended' : 'active',
        action === 'suspend' ? reason.trim() : null, action === 'suspend' ? req.user.id : null]);
    if (!changed) throw new AppError(404, 'Member not found');
    await emailChanges.cancelPending(c, changed.id);   // its sessions just ended, so must any email-change link
    // A suspended sharer stops selling at once (audit M-4). Reactivating never puts offers back on sale: an
    // admin checks and resumes each one on Admin → Listings (owner decision, 2026-12-15).
    let pausedOffers = 0;
    if (action === 'suspend') {
      ({ rowCount: pausedOffers } = await c.query(
        `UPDATE subscriptions SET status='paused', paused_reason='owner_suspended', updated_at=now() WHERE owner_id=$1 AND status='active'`, [changed.id]));
    }
    await audit(c, { userId: req.user.id, action: `member.${action}`, entityType: 'user', entityId: changed.id, details: { reason: changed.suspension_reason, pausedOffers } });
    return { ...changed, pausedOffers };
  });
  res.json(member);
});

exports.listOrders = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT p.id,p.flutterwave_reference,p.user_id,p.subscription_id,p.membership_id,p.purpose,
            p.amount,p.currency,p.status,p.payment_method,p.created_at,p.verified_at,p.needs_manual_review,
            u.full_name AS member_name,u.email AS member_email,s.title AS listing_title,
            s.ownership_type,s.sharing_method,sv.name AS service_name,
            m.status AS membership_status,m.fulfilment_status
       FROM payments p JOIN users u ON u.id=p.user_id
       JOIN subscriptions s ON s.id=p.subscription_id JOIN services sv ON sv.id=s.service_id
       LEFT JOIN memberships m ON m.id=p.membership_id
      ORDER BY p.created_at DESC LIMIT 300`);
  res.json(rows);
});

exports.listTransactions = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT id,transaction_type,reference_type,reference_id,debit_account,credit_account,
            amount,currency,created_at
       FROM financial_ledger ORDER BY created_at DESC,id DESC LIMIT 500`);
  res.json(rows);
});

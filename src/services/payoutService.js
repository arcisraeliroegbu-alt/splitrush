// Funds release evaluation, sharer balances and manually-approved payouts (spec sections 12-13).
const crypto = require('crypto');
const db = require('../config/database');
const flw = require('../config/flutterwave');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { getSetting } = require('../config/settings');
const { toNaira } = require('../utils/money');
const ledger = require('./ledgerService');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');

// Marks earnings payable ONLY when every release condition holds. One atomic UPDATE so nothing is half-released.
async function evaluateFundsRelease() {
  return db.withTransaction(async (c) => {
    const result = await c.query(
      `UPDATE protected_funds f SET status = 'eligible'
         FROM payments p
        WHERE f.payment_id = p.id
          AND f.status IN ('protected','partially_refunded')
          AND f.release_eligible_at <= now()
          AND p.status IN ('successful','partially_refunded') AND p.needs_manual_review = false
          AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.membership_id = f.membership_id
                AND (d.status = ANY($1) OR (d.status = 'decided' AND d.resolved_at > now() - interval '72 hours')))
          AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = f.payment_id AND r.status IN ('pending_admin','approved','processing'))
       RETURNING f.id, f.owner_id, f.owner_amount`,
      [C.OPEN_DISPUTE]);
    for (const earning of result.rows) {
      await c.query(
        `UPDATE wallets SET pending_balance=pending_balance-$2,available_balance=available_balance+$2,updated_at=now() WHERE user_id=$1`,
        [earning.owner_id, earning.owner_amount]);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
         SELECT id,$1,'earning_available',$2,'NGN','successful','EARN-AVAILABLE-' || $3::text,'protected_fund',$3,$4
         FROM wallets WHERE user_id=$1
         ON CONFLICT(reference) DO NOTHING`,
        [earning.owner_id, earning.owner_amount, earning.id, 'Sharer earning available for withdrawal']);
    }
    return result.rowCount;
  });
}

const sum = (rows) => rows.reduce((a, r) => a + r.owner_amount, 0);

async function getBalance(ownerId) {
  const { rows } = await db.query(`SELECT owner_amount FROM protected_funds WHERE owner_id = $1 AND status = 'eligible' AND payout_id IS NULL`, [ownerId]);
  return { available: sum(rows), currency: C.CURRENCY };
}
async function getProtectedSummary(ownerId) {
  const { rows } = await db.query(`SELECT status, count(*) AS count, COALESCE(sum(owner_amount),0) AS amount FROM protected_funds WHERE owner_id = $1 GROUP BY status`, [ownerId]);
  return rows;
}
async function getEarnings(ownerId) {
  const { rows } = await db.query(
    `SELECT f.id, f.membership_id, f.gross_amount, f.platform_fee, f.owner_amount, f.status, f.release_eligible_at, f.period_end
       FROM protected_funds f WHERE f.owner_id = $1 ORDER BY f.created_at DESC LIMIT 100`, [ownerId]);
  return rows;
}
const listPayouts = async (ownerId) => (await db.query('SELECT * FROM payouts WHERE owner_id = $1 ORDER BY created_at DESC', [ownerId])).rows;

async function requestPayout(ownerId, idempotencyKey) {
  return db.withTransaction(async (c) => {
    const { rows: [p] } = await c.query('SELECT * FROM owner_profiles WHERE user_id = $1 FOR UPDATE', [ownerId]);
    if (!p || p.verification_status !== 'verified' || !p.payout_account_reference) throw new AppError(403, 'Verify your identity and payout account first');
    // Cooling-off after a payout account change blocks account-takeover cash-outs.
    if (p.payout_account_changed_at && Date.now() - +new Date(p.payout_account_changed_at) < C.PAYOUT_COOLING_OFF_MS) throw new AppError(403, 'Payout account was changed recently. Try again in 72 hours.');
    const { rows: funds } = await c.query(`SELECT id, owner_amount FROM protected_funds WHERE owner_id = $1 AND status = 'eligible' AND payout_id IS NULL FOR UPDATE`, [ownerId]);
    const total = sum(funds);
    const min = await getSetting('min_payout');
    if (total < min) throw new AppError(422, `Minimum payout is ${min / 100} NGN`, 'BELOW_MINIMUM');
    const { rows: [payout] } = await c.query(
      `INSERT INTO payouts(owner_id, amount, bank_account_reference, reference, idempotency_key) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [ownerId, total, p.payout_account_reference, `PAYOUT-${crypto.randomUUID()}`, idempotencyKey || null]);
    await c.query('UPDATE protected_funds SET payout_id = $1 WHERE id = ANY($2)', [payout.id, funds.map((f) => f.id)]); // locks these funds to this payout
    return payout;
  });
}

// Admin approves or rejects. Approval sends the transfer only if payouts are enabled (custody confirmed).
async function adminProcess(adminId, payoutId, action) {
  const payout = await db.withTransaction(async (c) => {
    const { rows: [po] } = await c.query('SELECT * FROM payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    if (!po || !['pending', 'under_review'].includes(po.status)) throw new AppError(409, 'Payout is not awaiting review');  // blocks double processing
    if (action === 'reject') {
      await c.query(`UPDATE payouts SET status = 'rejected', processed_by = $2, processed_at = now() WHERE id = $1`, [payoutId, adminId]);
      await c.query('UPDATE protected_funds SET payout_id = NULL WHERE payout_id = $1', [payoutId]);  // funds become available again
      await notify(c, po.owner_id, 'payout_rejected', 'Your payout request was rejected.', { payoutId });
    } else {
      if (process.env.PAYOUTS_ENABLED !== 'true') throw new AppError(503, 'Payouts are disabled until the funds-custody arrangement is confirmed', 'PAYOUTS_DISABLED');
      await c.query(`UPDATE payouts SET status = 'approved', processed_by = $2 WHERE id = $1`, [payoutId, adminId]);
    }
    await audit(c, { userId: adminId, action: `payout.${action}`, entityType: 'payout', entityId: payoutId, details: { amount: po.amount } });
    return { ...po, action };
  });
  if (action === 'reject') return { id: payoutId, status: 'rejected' };
  try {
    await flw.createTransfer({ reference: payout.reference, amount: toNaira(payout.amount), currency: payout.currency, beneficiary: payout.bank_account_reference, narration: 'Sharer payout' });
    await db.query(`UPDATE payouts SET status = 'processing' WHERE id = $1`, [payoutId]);
    return { id: payoutId, status: 'processing' };
  } catch (e) {
    await db.query(`UPDATE payouts SET status = 'failed', failure_reason = $2 WHERE id = $1`, [payoutId, e.message]);
    await db.query('UPDATE protected_funds SET payout_id = NULL WHERE payout_id = $1', [payoutId]);
    throw new AppError(502, `Transfer failed: ${e.message}`);
  }
}

// Called from the verified transfer webhook.
async function handleTransferEvent(data) {
  await db.withTransaction(async (c) => {
    const { rows: [po] } = await c.query('SELECT * FROM payouts WHERE reference = $1 FOR UPDATE', [data.reference]);
    if (!po || po.status !== 'processing') return;               // unknown or already finalised
    if (/success/i.test(data.status || '')) {
      await c.query(`UPDATE payouts SET status = 'paid', processed_at = now() WHERE id = $1`, [po.id]);
      await c.query(`UPDATE protected_funds SET status = 'released', released_at = now() WHERE payout_id = $1`, [po.id]);
      await ledger.record(c, { type: 'payout_paid', refType: 'payout', refId: po.id, from: C.ACCOUNTS.SHARER_PAYABLE, to: C.ACCOUNTS.PAYOUTS_CLEARING, amount: po.amount, currency: po.currency });
      await notify(c, po.owner_id, 'payout_paid', 'Your payout was sent.', { payoutId: po.id });
    } else if (/fail/i.test(data.status || '')) {
      await c.query(`UPDATE payouts SET status = 'failed', failure_reason = $2 WHERE id = $1`, [po.id, data.complete_message || 'transfer failed']);
      await c.query('UPDATE protected_funds SET payout_id = NULL WHERE payout_id = $1', [po.id]);
    }
  });
}

module.exports = { evaluateFundsRelease, getBalance, getProtectedSummary, getEarnings, listPayouts, requestPayout, adminProcess, handleTransferEvent };

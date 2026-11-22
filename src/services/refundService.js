// Refund calculation (exact elapsed hours), refund records, commission adjustment and Flutterwave processing.
const db = require('../config/database');
const flw = require('../config/flutterwave');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { splitCommission, refundForHours, toNaira } = require('../utils/money');
const ledger = require('./ledgerService');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');

const mergeIntervals = (iv) => {                      // merges overlapping [start,end] ranges so hours aren't double counted
  const sorted = [...iv].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e); else out.push([s, e]);
  }
  return out;
};
const sumMs = (iv) => iv.reduce((a, [s, e]) => a + (e - s), 0);

// Unfulfilled hours inside one paid period, built from recorded interruption timestamps.
async function computeUnfulfilledHours(client, { membershipId, periodStart, periodEnd }) {
  const { rows } = await client.query(
    `SELECT started_at, restored_at FROM access_interruptions
      WHERE membership_id = $1 AND started_at < $3 AND (restored_at IS NULL OR restored_at > $2)`,
    [membershipId, periodStart, periodEnd]);
  const restored = [], open = [];
  for (const r of rows) {
    const s = Math.max(+r.started_at, +periodStart);                                  // clip to the period
    const e = Math.min(r.restored_at ? +r.restored_at : +periodEnd, +periodEnd);      // unrestored runs to period end
    if (e > s) (r.restored_at ? restored : open).push([s, e]);
  }
  // De minimis rule: restored interruptions totalling 12h or less are not refundable.
  const counted = sumMs(mergeIntervals(restored)) <= C.DE_MINIMIS_HOURS * C.HOUR ? [] : restored;
  const totalMs = sumMs(mergeIntervals([...open, ...counted]));
  return Math.min(C.MEMBERSHIP_HOURS, Math.ceil(totalMs / C.HOUR));                   // whole hours, rounded up
}

async function alreadyRefunded(client, paymentId) {
  const { rows: [s] } = await client.query(
    `SELECT COALESCE(sum(amount),0) AS total FROM refunds WHERE payment_id = $1 AND status NOT IN ('rejected','failed')`, [paymentId]);
  return s.total;
}

// Re-derives commission/earnings from total refunds and books the DIFFERENCE in the ledger.
// Safe to call repeatedly (idempotent): it always computes from the refunds table.
async function syncFunds(client, paymentId, { fundsStatus } = {}) {
  const { rows: [p] } = await client.query('SELECT * FROM payments WHERE id = $1', [paymentId]);
  const total = await alreadyRefunded(client, paymentId);
  const earned = p.amount - total;
  const { fee, net } = splitCommission(earned);       // commission recalculated on EARNED value (10% of what was kept)
  const { rows: [f] } = await client.query('SELECT * FROM protected_funds WHERE payment_id = $1 FOR UPDATE', [paymentId]);
  if (f) {
    const dOwner = (f.owner_amount + f.fee_recovered) - net;
    const dFee = f.platform_fee - fee;
    const R = C.ACCOUNTS;
    if (dOwner > 0) await ledger.record(client, { type: 'refund_owner_share', refType: 'payment', refId: p.id, from: R.SHARER_PAYABLE, to: R.REFUNDS_PAYABLE, amount: dOwner });
    if (dOwner < 0) await ledger.record(client, { type: 'refund_reversal', refType: 'payment', refId: p.id, from: R.REFUNDS_PAYABLE, to: R.SHARER_PAYABLE, amount: -dOwner });
    if (dFee > 0) await ledger.record(client, { type: 'commission_reversal', refType: 'payment', refId: p.id, from: R.PLATFORM_REVENUE, to: R.REFUNDS_PAYABLE, amount: dFee });
    if (dFee < 0) await ledger.record(client, { type: 'commission_restored', refType: 'payment', refId: p.id, from: R.REFUNDS_PAYABLE, to: R.PLATFORM_REVENUE, amount: -dFee });
    const status = earned === 0 ? 'reversed' : (fundsStatus || f.status);
    await client.query(
      `UPDATE protected_funds SET platform_fee = $2, owner_amount = $3, status = $4 WHERE id = $1`,
      [f.id, fee, net - f.fee_recovered, f.status === 'released' ? f.status : status]);
    if (f.status === 'released' && dOwner > 0) {
      // Money already paid out cannot be clawed back automatically (spec section 9): flag for recovery.
      await client.query(`INSERT INTO risk_flags(subject_type, subject_id, flag_type, source) VALUES ('payment',$1,'refund_after_payout','refundService')`, [String(paymentId)]);
    }
  }
  const pStatus = total === 0 ? null : (total >= p.amount ? 'refunded' : 'partially_refunded');
  if (pStatus) await client.query('UPDATE payments SET status = $2 WHERE id = $1', [paymentId, pStatus]);
  else await client.query(`UPDATE payments SET status = 'successful' WHERE id = $1 AND status = 'partially_refunded'`, [paymentId]);
}

// Creates a refund record (never overwrites the payment). Idempotent via a unique key.
async function createRefund(client, { paymentId, membershipId, disputeId, amount, reason, requestedBy, approvedBy, status = 'approved', key }) {
  const { rows: [p] } = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]); // lock: serialises concurrent refunds
  const remaining = p.amount - (await alreadyRefunded(client, paymentId));
  const amt = Math.min(amount, remaining);               // a refund can never exceed what is left of the payment
  if (amt <= 0) return null;
  const idem = key || `refund:${disputeId || reason}:${paymentId}`;
  const ins = await client.query(
    `INSERT INTO refunds(payment_id, membership_id, dispute_id, requested_by, amount, currency, reason, status, approved_by, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
    [paymentId, membershipId || null, disputeId || null, requestedBy || null, amt, p.currency, reason, status, approvedBy || null, idem]);
  if (!ins.rowCount) {                                   // duplicate request: return the original, change nothing
    const { rows: [existing] } = await client.query('SELECT * FROM refunds WHERE idempotency_key = $1', [idem]);
    return existing;
  }
  await syncFunds(client, paymentId, { fundsStatus: 'refund_pending' });
  return ins.rows[0];
}

// Sends an approved refund to Flutterwave. The row is flipped to 'processing' FIRST (in its own
// transaction) so a second worker cannot send the same refund twice.
async function processRefund(refundId) {
  const claimed = await db.withTransaction(async (c) => {
    const { rows: [r] } = await c.query(
      `SELECT r.*, p.flutterwave_transaction_id FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.id = $1 FOR UPDATE OF r`, [refundId]);
    if (!r || r.status !== 'approved') return null;
    await c.query(`UPDATE refunds SET status = 'processing' WHERE id = $1`, [refundId]);
    return r;
  });
  if (!claimed) return;
  try {
    const out = await flw.refund(claimed.flutterwave_transaction_id, toNaira(claimed.amount));
    await db.query(`UPDATE refunds SET flutterwave_refund_id = $2, processed_at = now(), last_error = NULL WHERE id = $1`, [refundId, String(out.data && out.data.id || '')]);
  } catch (e) {
    await db.query(`UPDATE refunds SET status = 'approved', last_error = $2 WHERE id = $1`, [refundId, e.message]); // retried by the job
  }
}
const processApproved = async () => {
  const { rows } = await db.query(`SELECT id FROM refunds WHERE status = 'approved' ORDER BY created_at LIMIT 50`);
  for (const r of rows) await processRefund(r.id);
};

// Confirms 'processing' refunds with Flutterwave and marks them completed.
async function reconcileProcessing() {
  const { rows } = await db.query(`SELECT * FROM refunds WHERE status = 'processing' AND flutterwave_refund_id IS NOT NULL AND flutterwave_refund_id <> ''`);
  for (const r of rows) {
    try {
      const data = await flw.getRefund(r.flutterwave_refund_id);
      if (/completed|successful/i.test(data.status || '')) {
        await db.withTransaction(async (c) => {
          await c.query(`UPDATE refunds SET status = 'completed' WHERE id = $1`, [r.id]);
          const { rows: [p] } = await c.query('SELECT user_id FROM payments WHERE id = $1', [r.payment_id]);
          await c.query(`UPDATE protected_funds SET status = CASE WHEN status = 'reversed' THEN 'reversed' ELSE 'partially_refunded' END WHERE payment_id = $1 AND status = 'refund_pending'`, [r.payment_id]);
          await notify(c, p.user_id, 'refund_completed', 'Your refund has been processed.', { refundId: r.id });
        });
      }
    } catch (e) { console.error('refund reconcile failed', r.id, e.message); }
  }
  // Refunds stuck in 'processing' without a provider id (crash mid-call) need a human to check Flutterwave.
  await db.query(`INSERT INTO risk_flags(subject_type, subject_id, flag_type, source)
    SELECT 'refund', id::text, 'stuck_processing', 'refundService' FROM refunds
     WHERE status = 'processing' AND (flutterwave_refund_id IS NULL OR flutterwave_refund_id = '') AND created_at < now() - interval '15 minutes'
       AND NOT EXISTS (SELECT 1 FROM risk_flags WHERE subject_id = refunds.id::text AND flag_type = 'stuck_processing')`);
}

// Admin confirmation of a refund that automatic rules proposed (payments above the dispute threshold).
async function approve(adminId, refundId) {
  const refund = await db.withTransaction(async (c) => {
    const { rows: [r] } = await c.query('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId]);
    if (!r || r.status !== 'pending_admin') throw new AppError(409, 'Refund is not awaiting approval');
    await c.query(`UPDATE refunds SET status = 'approved', approved_by = $2 WHERE id = $1`, [refundId, adminId]);
    if (r.dispute_id) {
      await c.query(`UPDATE disputes SET status = 'decided', resolved_by = $2, resolved_at = now() WHERE id = $1`, [r.dispute_id, adminId]);
      await require('./disputeService').restoreMembershipAfterDecision(c, r.membership_id, r.amount);
      await require('./disputeService').afterConfirmedRefund(c, r.dispute_id);
    }
    await audit(c, { userId: adminId, action: 'refund.approve', entityType: 'refund', entityId: refundId, details: { amount: r.amount } });
    return r;
  });
  await processRefund(refund.id);
  return { id: refundId, status: 'approved' };
}

async function reject(adminId, refundId, reason) {
  return db.withTransaction(async (c) => {
    const { rows: [r] } = await c.query('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId]);
    if (!r || r.status !== 'pending_admin') throw new AppError(409, 'Refund is not awaiting approval');
    await c.query(`UPDATE refunds SET status = 'rejected', approved_by = $2, last_error = $3 WHERE id = $1`, [refundId, adminId, reason]);
    await syncFunds(c, r.payment_id, { fundsStatus: 'disputed' }); // restores earnings; dispute goes back to manual review
    await audit(c, { userId: adminId, action: 'refund.reject', entityType: 'refund', entityId: refundId, details: { reason } });
    return { id: refundId, status: 'rejected' };
  });
}

module.exports = { computeUnfulfilledHours, alreadyRefunded, createRefund, syncFunds, processRefund, processApproved, reconcileProcessing, approve, reject, refundForHours };

// Refund calculation (exact elapsed hours), refund records, commission/earning adjustment, crediting
// the joiner's SplitRush wallet (agreed: every refund goes to the wallet), and sharer debts when a
// refund comes out of an earning that was already released to the sharer.
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { refundForHours, roundDiv } = require('../utils/money');
const ledger = require('./ledgerService');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');

const RELEASED = ['eligible', 'released'];       // earning already moved to the sharer's wallet (or paid out)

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

// Whole hours in one paid period: the refund formula's denominator. Plans can last 1-366 days (audit M-1).
const periodHours = (periodStart, periodEnd) => Math.max(1, Math.round((+new Date(periodEnd) - +new Date(periodStart)) / C.HOUR));

// When a reported problem starts counting for AUTOMATIC refunds (audit H-1). The joiner may claim any start;
// it counts from at most REFUND_LOOKBACK_MS before now, and never before the joiner last said access works.
// "It never worked" (neverWorked) counts from delivery when reported within NEVER_WORKED_REPORT_MS of it.
// claimedStartedAt is set only when the claim is earlier than what counts: an admin can accept it in a case.
async function refundableStart(client, m, { claimedAt, neverWorked = false, now = new Date() } = {}) {
  const { rows: [yes] } = await client.query(
    `SELECT max(responded_at) AS at FROM access_checks WHERE membership_id = $1 AND response = 'yes'`, [m.id]);
  const confirmed = m.access_confirmed_at && m.confirmed_by === 'joiner' ? +new Date(m.access_confirmed_at) : 0;
  const lastWorked = Math.max(confirmed, yes.at ? +new Date(yes.at) : 0);
  const delivered = m.delivered_at ? +new Date(m.delivered_at) : 0;
  const never = neverWorked && !lastWorked && delivered > 0;
  const wanted = claimedAt ? +new Date(claimedAt) : (never ? delivered : +now);
  const claimed = Math.max(+new Date(m.start_date), Math.min(wanted, +now));
  const floor = never && +now - delivered <= C.NEVER_WORKED_REPORT_MS ? delivered : Math.max(+now - C.REFUND_LOOKBACK_MS, lastWorked);
  const startedAt = Math.max(claimed, floor);
  return { startedAt: new Date(startedAt), claimedStartedAt: startedAt - claimed > C.MIN ? new Date(claimed) : null };
}

// Unfulfilled hours inside one paid period, built from recorded interruption timestamps. claimed: true uses
// the earlier start the joiner claimed, where there is one (only ever by an admin's decision).
async function computeUnfulfilledHours(client, { membershipId, periodStart, periodEnd, claimed = false }) {
  const from = claimed ? 'COALESCE(claimed_started_at, started_at)' : 'started_at';
  const { rows } = await client.query(
    `SELECT ${from} AS started_at, restored_at FROM access_interruptions
      WHERE membership_id = $1 AND ${from} < $3 AND (restored_at IS NULL OR restored_at > $2)`,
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
  return Math.min(periodHours(periodStart, periodEnd), Math.ceil(totalMs / C.HOUR));                   // whole hours, rounded up
}

async function alreadyRefunded(client, paymentId) {
  const { rows: [s] } = await client.query(
    `SELECT COALESCE(sum(amount),0) AS total FROM refunds WHERE payment_id = $1 AND status NOT IN ('rejected','failed')`, [paymentId]);
  return s.total;
}

// Re-derives commission/earnings from total refunds and books the DIFFERENCE in the ledger.
// Safe to call repeatedly (idempotent): it always computes from the refunds table.
//  - Earning still held: the sharer's held (pending) balance shrinks with it.
//  - Earning already released: the sharer's share becomes a debt (agreed: SplitRush refunds the
//    joiner now and recovers from the sharer's next earnings).
async function syncFunds(client, paymentId, { fundsStatus, refundId } = {}) {
  const { rows: [p] } = await client.query(
    `SELECT p.*,s.ownership_type FROM payments p
       JOIN subscriptions s ON s.id=p.subscription_id WHERE p.id=$1`, [paymentId]);
  const total = await alreadyRefunded(client, paymentId);
  const earned = p.amount - total;
  // What is left of the payment keeps the payment's ORIGINAL split between the sharer and SplitRush
  // (agreed fix; previously re-split 90/10). Rounded half-up to the kobo; full refunds leave 0/0.
  const net = p.ownership_type === 'official' || !p.amount ? 0 : roundDiv(earned * Number(p.owner_earning), Number(p.amount));
  const fee = earned - net;
  const { rows: [f] } = await client.query('SELECT * FROM protected_funds WHERE payment_id = $1 FOR UPDATE', [paymentId]);
  if (f) {
    const dOwner = (f.owner_amount + f.fee_recovered) - net;
    const dFee = f.platform_fee - fee;
    const R = C.ACCOUNTS;
    if (dOwner > 0) await ledger.record(client, { type: 'refund_owner_share', refType: 'payment', refId: p.id, from: R.SHARER_PAYABLE, to: R.REFUNDS_PAYABLE, amount: dOwner });
    if (dOwner < 0) await ledger.record(client, { type: 'refund_reversal', refType: 'payment', refId: p.id, from: R.REFUNDS_PAYABLE, to: R.SHARER_PAYABLE, amount: -dOwner });
    if (dFee > 0) await ledger.record(client, { type: 'commission_reversal', refType: 'payment', refId: p.id, from: R.PLATFORM_REVENUE, to: R.REFUNDS_PAYABLE, amount: dFee });
    if (dFee < 0) await ledger.record(client, { type: 'commission_restored', refType: 'payment', refId: p.id, from: R.REFUNDS_PAYABLE, to: R.PLATFORM_REVENUE, amount: -dFee });
    const released = RELEASED.includes(f.status);
    // An admin hold survives a refund of part of the earning (audit M-3).
    const next = f.hold_reason && fundsStatus === 'refund_pending' ? 'on_hold' : (fundsStatus || f.status);
    const status = released ? f.status : (earned === 0 ? 'reversed' : next);
    const newOwnerAmount = Math.max(0, net - f.fee_recovered);
    await client.query(`UPDATE protected_funds SET platform_fee = $2, owner_amount = $3, status = $4 WHERE id = $1`,
      [f.id, fee, newOwnerAmount, status]);
    const ownerDelta = f.owner_amount - newOwnerAmount;          // positive: the sharer's earning went down
    if (f.owner_id && ownerDelta !== 0 && !released) {
      await client.query('UPDATE wallets SET pending_balance = pending_balance - $2, updated_at = now() WHERE user_id = $1',
        [f.owner_id, ownerDelta]);
      await client.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
         SELECT id,$1,$2,$3,'NGN','successful',$4,'payment',$5,$6,'earnings' FROM wallets WHERE user_id=$1
         ON CONFLICT(reference) DO NOTHING`,
        [f.owner_id, ownerDelta > 0 ? 'earning_deduction' : 'earning_pending', Math.abs(ownerDelta),
          `EARN-ADJ-${paymentId}-${refundId || total}-${ownerDelta > 0 ? 'deduct' : 'restore'}`, paymentId,
          ownerDelta > 0 ? 'Refund to a member taken from an earning on hold' : 'Earning on hold restored (refund cancelled)']);
    }
    if (f.owner_id && released && refundId) {
      if (ownerDelta > 0) {
        const { rows: [r] } = await client.query('SELECT status FROM refunds WHERE id=$1', [refundId]);
        const ins = await client.query(
          `INSERT INTO sharer_debts(owner_id, refund_id, payment_id, amount, status, reason)
           VALUES ($1,$2,$3,$4,$5,'Refund after the earning was released') ON CONFLICT (refund_id) DO NOTHING RETURNING id`,
          [f.owner_id, refundId, paymentId, ownerDelta, r && ['completed'].includes(r.status) ? 'open' : 'pending']);
        if (ins.rowCount) {
          await notify(client, f.owner_id, 'sharer_debt', `A member was refunded after your earning was released. ₦${Math.round(ownerDelta / 100).toLocaleString('en-NG')} will be taken from your next earnings, or you can pay it from your balance. Withdrawals are paused until it is cleared.`, { debtId: ins.rows[0].id });
        }
      } else if (ownerDelta < 0) {
        await client.query(`UPDATE sharer_debts SET status='cancelled' WHERE refund_id=$1 AND status='pending'`, [refundId]);
      }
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
    `INSERT INTO refunds(payment_id, membership_id, dispute_id, requested_by, amount, currency, reason, status, approved_by, idempotency_key, destination)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'wallet') ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
    [paymentId, membershipId || null, disputeId || null, requestedBy || null, amt, p.currency, reason, status, approvedBy || null, idem]);
  if (!ins.rowCount) {                                   // duplicate request: return the original, change nothing
    const { rows: [existing] } = await client.query('SELECT * FROM refunds WHERE idempotency_key = $1', [idem]);
    return existing;
  }
  await syncFunds(client, paymentId, { fundsStatus: 'refund_pending', refundId: ins.rows[0].id });
  return ins.rows[0];
}

// A seat that ends early (left, or refunded in a case) also gives back every later period already paid for:
// those months will never be served (audit H-2). Full refunds, fee included. Call inside the transaction
// that ends the seat, then processRefund each one after commit (the refunds job is the backstop).
async function refundPrepaidPeriods(client, membershipId, { requestedBy = null, approvedBy = null } = {}) {
  const { rows } = await client.query(
    `SELECT payment_id FROM protected_funds WHERE membership_id = $1 AND period_start > now() AND status <> 'reversed' ORDER BY period_start`, [membershipId]);
  const created = [];
  for (const { payment_id: paymentId } of rows) {
    const r = await createRefund(client, { paymentId, membershipId, amount: Number.MAX_SAFE_INTEGER, reason: 'prepaid_period_not_served',
      requestedBy, approvedBy, status: 'approved', key: `refund:prepaid:${paymentId}` });
    if (r) created.push(r);
  }
  return created;
}

// Credits an approved refund to the payer's SplitRush wallet. One transaction: the refund row is
// locked, the wallet credit uses a unique reference, so a refund can never be credited twice.
// The ₦50,000 wallet cap does not apply (it only limits top-ups).
async function processRefund(refundId) {
  return db.withTransaction(async (c) => {
    const { rows: [r] } = await c.query(
      `SELECT r.*, p.user_id, p.subscription_id FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.id = $1 FOR UPDATE OF r`, [refundId]);
    if (!r || r.status !== 'approved') return null;
    await c.query(`INSERT INTO wallets(user_id,currency) VALUES ($1,'NGN') ON CONFLICT (user_id) DO NOTHING`, [r.user_id]);
    const { rows: [wallet] } = await c.query('SELECT id FROM wallets WHERE user_id=$1 FOR UPDATE', [r.user_id]);
    const ins = await c.query(
      `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
       VALUES ($1,$2,'refund',$3,$4,'successful',$5,'refund',$6,$7) ON CONFLICT(reference) DO NOTHING RETURNING id`,
      [wallet.id, r.user_id, r.amount, r.currency, `REFUND-${r.id}`, r.id, 'Refund to your SplitRush wallet']);
    if (ins.rowCount) {
      await c.query('UPDATE wallets SET available_balance = available_balance + $2, updated_at = now() WHERE id = $1', [wallet.id, r.amount]);
      await ledger.record(c, { type: 'refund_to_wallet', refType: 'refund', refId: r.id, from: C.ACCOUNTS.REFUNDS_PAYABLE, to: C.ACCOUNTS.HELD, amount: r.amount, currency: r.currency });
    }
    await c.query(`UPDATE refunds SET status='completed', destination='wallet', credited_at=now(), processed_at=now(), last_error=NULL WHERE id=$1`, [r.id]);
    await c.query(
      `UPDATE protected_funds SET status = CASE WHEN status = 'reversed' THEN 'reversed' ELSE 'partially_refunded' END
        WHERE payment_id = $1 AND status = 'refund_pending'`, [r.payment_id]);
    await c.query(`UPDATE sharer_debts SET status='open' WHERE refund_id=$1 AND status='pending'`, [r.id]);
    await notify(c, r.user_id, 'refund_completed', `₦${Math.round(r.amount / 100).toLocaleString('en-NG')} was refunded to your SplitRush wallet.`, { refundId: r.id, membershipId: r.membership_id });
    await audit(c, { userId: r.approved_by || r.requested_by, action: 'refund.credited_to_wallet', entityType: 'refund', entityId: r.id, details: { amount: r.amount } });
    return { id: r.id, status: 'completed' };
  });
}

// Backstop job: credits any approved refund that was not processed straight after its transaction.
const processApproved = async () => {
  const { rows } = await db.query(`SELECT id FROM refunds WHERE status = 'approved' ORDER BY created_at LIMIT 50`);
  for (const r of rows) {
    try { await processRefund(r.id); } catch (e) { console.error('[refund] credit failed', r.id, e.message); require('../monitoring').reportBackground(e, 'reconcileRefunds', 'credit_refund'); }
  }
};

// Admin confirmation of a refund that automatic rules proposed (payments above the dispute threshold).
async function approve(adminId, refundId) {
  const { refund, prepaid } = await db.withTransaction(async (c) => {
    const { rows: [r] } = await c.query('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId]);
    let later = [];
    if (!r || r.status !== 'pending_admin') throw new AppError(409, 'Refund is not awaiting approval');
    await c.query(`UPDATE refunds SET status = 'approved', approved_by = $2 WHERE id = $1`, [refundId, adminId]);
    if (r.dispute_id) {
      await c.query(`UPDATE disputes SET status = 'decided', resolved_by = $2, resolved_at = now() WHERE id = $1`, [r.dispute_id, adminId]);
      later = await require('./disputeService').restoreMembershipAfterDecision(c, r.membership_id, r.payment_id, { adminId });
      await require('./disputeService').afterConfirmedRefund(c, r.dispute_id);
    }
    await audit(c, { userId: adminId, action: 'refund.approve', entityType: 'refund', entityId: refundId, details: { amount: r.amount } });
    return { refund: r, prepaid: later };
  });
  await processRefund(refund.id);
  for (const p of prepaid) await processRefund(p.id);
  return { id: refundId, status: 'completed' };
}

async function reject(adminId, refundId, reason) {
  return db.withTransaction(async (c) => {
    const { rows: [r] } = await c.query('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId]);
    if (!r || r.status !== 'pending_admin') throw new AppError(409, 'Refund is not awaiting approval');
    await c.query(`UPDATE refunds SET status = 'rejected', approved_by = $2, last_error = $3 WHERE id = $1`, [refundId, adminId, reason]);
    await syncFunds(c, r.payment_id, { fundsStatus: 'disputed', refundId }); // restores earnings; dispute goes back to manual review
    await audit(c, { userId: adminId, action: 'refund.reject', entityType: 'refund', entityId: refundId, details: { reason } });
    return { id: refundId, status: 'rejected' };
  });
}

module.exports = { periodHours, refundableStart, refundPrepaidPeriods, computeUnfulfilledHours, alreadyRefunded, createRefund, syncFunds, processRefund, processApproved, approve, reject, refundForHours };

// Sharer earnings: the 30-day hold, release into the SplitRush wallet, debt recovery, admin holds and
// the sharer's earnings summary. Money only leaves SplitRush through reviewed wallet withdrawals
// (walletService); the old separate payout-request path was retired so earnings can't be paid twice.
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const ledger = require('./ledgerService');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');

const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;

// Takes what a sharer owes from money that just became available (oldest debt first).
async function recoverDebts(c, ownerId, availableNow, sourceRef) {
  if (availableNow <= 0) return 0;
  const { rows: debts } = await c.query(
    `SELECT * FROM sharer_debts WHERE owner_id=$1 AND status='open' ORDER BY created_at FOR UPDATE`, [ownerId]);
  let left = availableNow;
  let taken = 0;
  for (const d of debts) {
    if (left <= 0) break;
    const take = Math.min(d.amount - d.recovered_amount, left);
    if (take <= 0) continue;
    const ins = await c.query(
      `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
       SELECT id,$1,'debt_recovery',$2,'NGN','successful',$3,'sharer_debt',$4,'Amount owed after a member refund','earnings' FROM wallets WHERE user_id=$1
       ON CONFLICT(reference) DO NOTHING RETURNING id`, [ownerId, take, `DEBT-${d.id}-${sourceRef}`, d.id]);
    if (!ins.rowCount) continue;                    // already recovered from this source
    await c.query('UPDATE wallets SET earnings_balance = earnings_balance - $2, updated_at = now() WHERE user_id = $1', [ownerId, take]);
    await c.query(
      `UPDATE sharer_debts SET recovered_amount = recovered_amount + $2,
              status = CASE WHEN recovered_amount + $2 >= amount THEN 'settled' ELSE status END,
              settled_at = CASE WHEN recovered_amount + $2 >= amount THEN now() ELSE settled_at END WHERE id=$1`, [d.id, take]);
    await ledger.record(c, { type: 'debt_recovered', refType: 'sharer_debt', refId: d.id, from: C.ACCOUNTS.HELD, to: C.ACCOUNTS.SHARER_PAYABLE, amount: take });
    left -= take;
    taken += take;
  }
  return taken;
}

// Releases earnings ONLY when every rule holds (one transaction, under the job's advisory lock):
// access was delivered, the period + 48h (+ holdback) passed, no open dispute (or one decided in the
// last 72h appeal window), no pending refund, no unresolved problem report, and no admin hold.
async function evaluateFundsRelease() {
  return db.withTransaction(async (c) => {
    const result = await c.query(
      `UPDATE protected_funds f SET status = 'eligible', released_at = now()
         FROM payments p, memberships m
        WHERE f.payment_id = p.id AND m.id = f.membership_id AND f.owner_id IS NOT NULL
          AND f.status IN ('protected','partially_refunded')
          AND f.hold_reason IS NULL
          -- a period that began only after the seat had ended was never served (refunded, never paid out)
          AND NOT (m.status IN ('left','refunded','cancelled_no_delivery') AND f.period_start > COALESCE(m.cancelled_at, m.updated_at))
          AND f.release_eligible_at <= now()
          AND m.delivered_at IS NOT NULL
          AND p.status IN ('successful','partially_refunded') AND p.needs_manual_review = false
          AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.membership_id = f.membership_id
                AND (d.status = ANY($1) OR (d.status = 'decided' AND d.resolved_at > now() - interval '72 hours')))
          AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = f.payment_id AND r.status IN ('pending_admin','approved','processing'))
          AND NOT EXISTS (SELECT 1 FROM access_interruptions i WHERE i.membership_id = f.membership_id
                AND i.restored_at IS NULL AND i.joiner_choice IS DISTINCT FROM 'leave')
       RETURNING f.id, f.owner_id, f.owner_amount`,
      [C.OPEN_DISPUTE]);
    for (const earning of result.rows) {
      if (earning.owner_amount <= 0) continue;
      await c.query(
        `UPDATE wallets SET pending_balance=pending_balance-$2,earnings_balance=earnings_balance+$2,updated_at=now() WHERE user_id=$1`,
        [earning.owner_id, earning.owner_amount]);
      const ins = await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
         SELECT id,$1,'earning_available',$2,'NGN','successful',$5,'protected_fund',$3::uuid,$4,'earnings'
         FROM wallets WHERE user_id=$1
         ON CONFLICT(reference) DO NOTHING RETURNING id`,
        [earning.owner_id, earning.owner_amount, earning.id, 'Earning released to your Earnings balance', `EARN-AVAILABLE-${earning.id}`]);
      if (!ins.rowCount) continue;
      await ledger.record(c, { type: 'earning_released', refType: 'protected_fund', refId: earning.id, from: C.ACCOUNTS.SHARER_PAYABLE, to: C.ACCOUNTS.HELD, amount: earning.owner_amount });
      const recovered = await recoverDebts(c, earning.owner_id, earning.owner_amount, earning.id);
      await notify(c, earning.owner_id, 'earning_released', recovered
        ? `${naira(earning.owner_amount)} was released to your wallet; ${naira(recovered)} of it cleared money you owed.`
        : `${naira(earning.owner_amount)} was released to your wallet.`, { fundId: earning.id });
    }
    return result.rowCount;
  });
}

// Sharer chooses to clear what they owe from their current wallet balance (agreed option).
async function payDebtsFromBalance(ownerId) {
  return db.withTransaction(async (c) => {
    const { rows: [w] } = await c.query('SELECT earnings_balance FROM wallets WHERE user_id=$1 FOR UPDATE', [ownerId]);
    const { rows: [o] } = await c.query(`SELECT COALESCE(sum(amount - recovered_amount),0)::bigint AS owed FROM sharer_debts WHERE owner_id=$1 AND status='open'`, [ownerId]);
    if (!o.owed) throw new AppError(409, 'You do not owe anything');
    if (!w || w.earnings_balance <= 0) throw new AppError(422, 'Your Earnings balance is empty', 'INSUFFICIENT_FUNDS');
    const paid = await recoverDebts(c, ownerId, Math.min(w.earnings_balance, o.owed), `BAL-${Date.now()}`);
    await audit(c, { userId: ownerId, action: 'sharer_debt.pay_from_balance', entityType: 'user', entityId: ownerId, details: { paid } });
    return { paid, remaining: o.owed - paid };
  });
}

const FUND_LABEL = {
  protected: 'On hold', partially_refunded: 'On hold', refund_pending: 'On hold', disputed: 'Frozen (case open)',
  on_hold: 'Held by SplitRush', eligible: 'Released to wallet', released: 'Paid out', reversed: 'Refunded to member',
};

// Everything the sharer's Earnings page shows. Distinguishes money earned, held, frozen,
// available (wallet) and paid out, plus deductions, debts and withdrawals.
async function getEarnings(ownerId) {
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  const [items, [wallet], debts, withdrawals, [paid], [ded]] = await Promise.all([
    q(`SELECT f.id, f.status, f.owner_amount, f.gross_amount, f.period_start, f.period_end, f.release_eligible_at, f.released_at, f.hold_reason,
              sv.name AS service_name, s.title,
              trim(COALESCE(NULLIF(u.first_name,''), split_part(u.full_name,' ',1)) || COALESCE(' ' || left(NULLIF(u.last_name,''),1) || '.', '')) AS member_name,
              m.delivered_at, m.status AS membership_status,
              (SELECT COALESCE(sum(r.amount),0) FROM refunds r WHERE r.payment_id=f.payment_id AND r.status NOT IN ('rejected','failed')) AS refunded
         FROM protected_funds f JOIN memberships m ON m.id=f.membership_id JOIN users u ON u.id=m.user_id
         JOIN subscriptions s ON s.id=m.subscription_id JOIN services sv ON sv.id=s.service_id
        WHERE f.owner_id=$1 ORDER BY CASE WHEN f.status IN ('eligible','released','reversed') THEN 1 ELSE 0 END, f.release_eligible_at DESC LIMIT 200`, [ownerId]),
    q('SELECT earnings_balance, pending_balance FROM wallets WHERE user_id=$1', [ownerId]),
    q(`SELECT id, amount, recovered_amount, status, reason, created_at, settled_at FROM sharer_debts WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 50`, [ownerId]),
    q(`SELECT w.id, w.amount, w.status, w.source, w.created_at, w.processed_at, w.review_note, a.bank_name, a.account_last4
         FROM wallet_withdrawals w JOIN withdrawal_accounts a ON a.id=w.withdrawal_account_id WHERE w.user_id=$1 ORDER BY w.created_at DESC LIMIT 50`, [ownerId]),
    q(`SELECT COALESCE(sum(amount),0)::bigint AS total FROM wallet_withdrawals WHERE user_id=$1 AND status='successful'`, [ownerId]),
    q(`SELECT COALESCE(sum(amount) FILTER (WHERE type IN ('earning_deduction','debt_recovery')),0)::bigint AS total FROM wallet_transactions WHERE user_id=$1`, [ownerId]),
  ]);
  const sum = (rows, pred) => rows.filter(pred).reduce((a, r) => a + Number(r.owner_amount), 0);
  const soon = Date.now() + 7 * 24 * C.HOUR;
  return {
    summary: {
      available: wallet ? Number(wallet.earnings_balance) : 0,   // the Earnings balance (withdraw only)
      pending: wallet ? Number(wallet.pending_balance) : 0,      // pending earnings (shown, never withdrawable)
      onHold: sum(items, (r) => ['protected', 'partially_refunded', 'refund_pending'].includes(r.status)),
      frozen: sum(items, (r) => ['disputed', 'on_hold'].includes(r.status)),
      releasingSoon: sum(items, (r) => ['protected', 'partially_refunded'].includes(r.status) && r.delivered_at && +new Date(r.release_eligible_at) <= soon),
      totalEarned: sum(items, (r) => r.status !== 'reversed'),
      deducted: Number(ded.total),            // refunds taken from held earnings + debts recovered
      withdrawalPending: withdrawals.filter((w) => ['pending_review', 'approved', 'processing', 'uncertain', 'pending'].includes(w.status)).reduce((a, w) => a + Number(w.amount), 0),
      paidOut: Number(paid.total),
      owed: debts.filter((d) => ['open', 'pending'].includes(d.status)).reduce((a, d) => a + Number(d.amount) - Number(d.recovered_amount), 0),
    },
    items: items.map((r) => ({
      id: r.id, status: r.status, label: FUND_LABEL[r.status] || r.status, amount: Number(r.owner_amount), refunded: Number(r.refunded),
      serviceName: r.service_name, title: r.title, memberName: r.member_name, periodStart: r.period_start, periodEnd: r.period_end,
      releaseAt: r.delivered_at ? r.release_eligible_at : null, releasedAt: r.released_at, holdReason: r.hold_reason,
      awaitingDelivery: !r.delivered_at, membershipStatus: r.membership_status,
    })),
    debts, withdrawals,
  };
}

async function getProtectedSummary(ownerId) {
  const { rows } = await db.query(`SELECT status, count(*) AS count, COALESCE(sum(owner_amount),0) AS amount FROM protected_funds WHERE owner_id = $1 GROUP BY status`, [ownerId]);
  return rows;
}

// Admin hold / unhold (agreed: admins can never release before the agreed date).
async function holdFund(adminId, fundId, reason) {
  return db.withTransaction(async (c) => {
    const { rows: [f] } = await c.query('SELECT * FROM protected_funds WHERE id=$1 FOR UPDATE', [fundId]);
    if (!f || !f.owner_id) throw new AppError(404, 'Earning not found');
    if (!['protected', 'partially_refunded', 'disputed', 'on_hold'].includes(f.status)) throw new AppError(409, 'Only earnings that have not been released can be held');
    await c.query(
      `UPDATE protected_funds SET hold_reason=$2, held_by=$3, held_at=now(),
              status = CASE WHEN status='disputed' THEN status ELSE 'on_hold' END WHERE id=$1`, [f.id, reason, adminId]);
    await notify(c, f.owner_id, 'earning_held', `SplitRush placed an earning of ${naira(f.owner_amount)} on hold for review.`, { fundId: f.id });
    await audit(c, { userId: adminId, action: 'funds.hold', entityType: 'protected_fund', entityId: f.id, details: { reason } });
    return { id: f.id, status: 'on_hold' };
  });
}

async function unholdFund(adminId, fundId, reason) {
  return db.withTransaction(async (c) => {
    const { rows: [f] } = await c.query('SELECT * FROM protected_funds WHERE id=$1 FOR UPDATE', [fundId]);
    if (!f || !f.hold_reason) throw new AppError(409, 'This earning is not on hold');
    const { rows: [r] } = await c.query(`SELECT 1 FROM refunds WHERE payment_id=$1 AND status='completed' LIMIT 1`, [f.payment_id]);
    await c.query(
      `UPDATE protected_funds SET hold_reason=NULL, held_by=NULL, held_at=NULL,
              status = CASE WHEN status='on_hold' THEN $2 ELSE status END WHERE id=$1`, [f.id, r ? 'partially_refunded' : 'protected']);
    await notify(c, f.owner_id, 'earning_unheld', `The SplitRush hold on an earning of ${naira(f.owner_amount)} was lifted. It releases on its normal date.`, { fundId: f.id });
    await audit(c, { userId: adminId, action: 'funds.unhold', entityType: 'protected_fund', entityId: f.id, details: { reason } });
    return { id: f.id, status: 'released_from_hold' };
  });
}

module.exports = { evaluateFundsRelease, recoverDebts, payDebtsFromBalance, getEarnings, getProtectedSummary, holdFund, unholdFund };

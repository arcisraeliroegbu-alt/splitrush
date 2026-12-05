// Withdrawals through Paystack Transfers (design/WITHDRAWALS.md, design/PAYSTACK_REFERENCE.md).
// Money is kobo integers only. The browser sends an amount in whole naira, the balance it comes from,
// the PIN and an idempotency key; everything else (fee, net, recipient, limits) is decided here.
//
//   wallet_withdrawals.amount     what leaves the member's balance (the debit)
//   wallet_withdrawals.fee        Paystack transfer fee + stamp duty (W2: the member pays it)
//   wallet_withdrawals.net_amount what Paystack sends to the bank (amount = net_amount + fee)
//
// Life of a withdrawal (the ONLY place a status changes is transition()):
//   request  -> 'pending', money reserved (one transaction, wallet row locked, W6 index)
//   send     -> POST /transfer with the withdrawal's own reference (never a new one) -> 'processing'
//   webhook / reconciliation -> GET /transfer/verify/:reference -> 'successful' | 'failed' | 'reversed' | 'rejected'
//   failed / reversed / rejected -> money released exactly once (unique financial_ledger row)
// A 200 from POST /transfer is never treated as success.
const crypto = require('crypto');
const db = require('../config/database');
const C = require('../config/constants');
const paystack = require('../config/paystack');
const { getSetting } = require('../config/settings');
const pins = require('./pinService');
const { notify, notifyAdmins } = require('./notificationService');
const { audit } = require('../utils/audit');
const { AppError } = require('../utils/errors');
const { lagosDateTime } = require('../utils/dates');

const payoutsEnabled = () => process.env.PAYOUTS_ENABLED === 'true';
const SOURCES = { earnings: 'earnings_balance', spending: 'available_balance' };
const BALANCE_NAME = { earnings: 'Earnings balance', spending: 'Spending balance' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const masked = (last4) => `******${last4}`;
const TODAY_START = "(date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')";

// ---- Fees (W2) -------------------------------------------------------------------------------------------
// Paystack's fee for sending `net` kobo, charged to the Paystack balance on top of `net`.
function transferFee(net) {
  const F = C.PAYSTACK_TRANSFER_FEES;
  const band = F.bands.find((b) => net <= b.upTo).fee;
  return band + (net >= F.stampDutyFrom ? F.stampDuty : 0);
}
// For a requested amount (kobo): the largest net with net + fee(net) <= requested. The debit is
// net + fee, which equals the request except just above a fee step (then up to ₦49.99 less). Returns
// null if nothing above Paystack's own minimum could be sent.
function amountsFor(requested) {
  const F = C.PAYSTACK_TRANSFER_FEES;
  const fees = [...new Set(F.bands.flatMap((b) => [b.fee, b.fee + F.stampDuty]))];
  const edges = [...F.bands.map((b) => b.upTo).filter(Number.isFinite), F.stampDutyFrom - 1];
  const candidates = [...fees.map((f) => requested - f), ...edges.filter((e) => e < requested)];
  let best = null;
  for (const net of candidates) {
    if (!Number.isInteger(net) || net < F.minTransfer) continue;
    const fee = transferFee(net);
    if (net + fee <= requested && (!best || net > best.net)) best = { net, fee, debit: net + fee };
  }
  return best;
}

// ---- Limits (W3, W7) -----------------------------------------------------------------------------------
async function limits() {
  const [min, max, daily, review] = await Promise.all([
    getSetting('min_payout'), getSetting('max_withdrawal'), getSetting('daily_withdrawal_limit'), getSetting('withdrawal_review_threshold'),
  ]);
  return { min: Number(min), max: Number(max), daily: Number(daily), reviewAbove: Number(review) };
}
async function usedToday(q, userId) {
  const { rows: [r] } = await q.query(
    `SELECT COALESCE(sum(amount),0)::bigint AS n FROM wallet_withdrawals
      WHERE user_id=$1 AND provider='paystack' AND status IN ('pending','processing','successful') AND created_at >= ${TODAY_START}`, [userId]);
  return Number(r.n);
}

// Whole naira only (MVP), converted to kobo here.
function toKobo(amount) {
  if (!Number.isInteger(amount) || amount <= 0) throw new AppError(422, 'Enter a whole naira amount.', 'AMOUNT_INVALID');
  return amount * 100;
}
function checkSource(source) {
  if (!SOURCES[source]) throw new AppError(422, 'Choose which balance to withdraw from.', 'SOURCE_INVALID');
  return source;
}

// The member's active payout account, if it can receive a withdrawal right now; otherwise a reason.
async function payoutAccount(q, userId) {
  const { rows: [a] } = await q.query(
    `SELECT *, withdrawals_enabled_at > now() AS on_hold FROM withdrawal_accounts WHERE user_id=$1 AND is_active`, [userId]);
  return a || null;
}
function accountProblem(a) {
  if (!a) return new AppError(404, 'Add a payout account first.', 'NO_PAYOUT_ACCOUNT');
  if (a.status === 'pending_review') return new AppError(403, "Your payout account is being reviewed. You can withdraw once it's approved.", 'PAYOUT_ACCOUNT_NOT_VERIFIED');
  if (a.status !== 'verified') return new AppError(403, 'Please add a bank account in your own name.', 'PAYOUT_ACCOUNT_NOT_VERIFIED');
  if (a.bank_provider !== 'paystack' || !a.recipient_code) {
    return new AppError(409, 'Please add your bank account again so we can send withdrawals to it.', 'PAYOUT_ACCOUNT_NEEDS_UPDATE');
  }
  if (a.on_hold) {
    return new AppError(403, `For your security, withdrawals to your new account are available from ${lagosDateTime(a.withdrawals_enabled_at)}.`, 'ACCOUNT_COOLING_OFF');
  }
  return null;
}
async function cooldownOf(q, userId) {
  const { rows: [u] } = await q.query('SELECT role, withdrawals_blocked_until, withdrawals_blocked_until > now() AS active FROM users WHERE id=$1', [userId]);
  return u;
}
async function owed(q, userId) {
  const { rows: [o] } = await q.query(
    `SELECT COALESCE(sum(amount - recovered_amount),0)::bigint AS n FROM sharer_debts WHERE owner_id=$1 AND status IN ('open','pending')`, [userId]);
  return Number(o.n);
}

// ---- What the Withdraw window shows (§4.4) -------------------------------------------------------------
async function status(userId) {
  const [{ rows: [w] }, account, pin, user, debt, lim, used, { rows: [inflight] }, { rows: [change] }, { rows: [me] }, { rows: [rejected] }] = await Promise.all([
    db.query('SELECT available_balance, earnings_balance, pending_balance FROM wallets WHERE user_id=$1', [userId]),
    payoutAccount(db, userId),
    pins.state(userId),
    cooldownOf(db, userId),
    owed(db, userId),
    limits(),
    usedToday(db, userId),
    db.query(`SELECT id FROM wallet_withdrawals WHERE user_id=$1 AND provider='paystack' AND status IN ('pending','processing') LIMIT 1`, [userId]),
    db.query(`SELECT bank_name, account_last4 FROM withdrawal_accounts WHERE user_id=$1 AND status='pending_review' AND NOT is_active AND replaces_account_id IS NOT NULL`, [userId]),
    // What the window needs to pick its steps: legal name set? which "Confirm it's you" method?
    db.query('SELECT legal_name IS NOT NULL AS legal_name_set, password_hash IS NOT NULL AS has_password FROM users WHERE id=$1', [userId]),
    // The latest account an admin turned down (shown when there is no active account, §4.5).
    db.query(`SELECT bank_name, account_last4, review_reason FROM withdrawal_accounts
               WHERE user_id=$1 AND status='rejected' AND reviewed_by IS NOT NULL ORDER BY reviewed_at DESC LIMIT 1`, [userId]),
  ]);
  const problem = accountProblem(account);
  // Block reason, most important first; blockedUntil = the later of the account hold and the cooldown.
  const holds = [account && account.on_hold ? new Date(account.withdrawals_enabled_at) : null, user.active ? new Date(user.withdrawals_blocked_until) : null].filter(Boolean);
  const blockedUntil = holds.length ? new Date(Math.max(...holds)) : null;
  let blockReason = null;
  if (user.role === 'admin') blockReason = 'admin';
  else if (inflight) blockReason = 'inflight';
  else if (account && account.status === 'pending_review') blockReason = 'account_review';
  else if (problem && problem.code === 'PAYOUT_ACCOUNT_NEEDS_UPDATE') blockReason = 'account_update';
  else if (pin.locked) blockReason = 'pin_locked';
  else if (debt > 0) blockReason = 'debt';
  else if (user.active) blockReason = 'security_change';
  else if (account && account.on_hold) blockReason = 'payout_change';
  return {
    availableBalanceKobo: w ? Number(w.earnings_balance) : 0,          // released earnings
    spendingBalanceKobo: w ? Number(w.available_balance) : 0,
    pendingEarningsKobo: w ? Number(w.pending_balance) : 0,            // never withdrawable
    payoutAccount: account ? {
      bankName: account.bank_name, last4: account.account_last4, maskedNumber: masked(account.account_last4),
      accountName: account.account_name, status: account.status, ready: !problem,
    } : null,
    payoutChange: change ? { bankName: change.bank_name, maskedNumber: masked(change.account_last4) } : null,
    rejectedAccount: !account && rejected
      ? { bankName: rejected.bank_name, maskedNumber: masked(rejected.account_last4), reason: rejected.review_reason } : null,
    legalNameSet: Boolean(me && me.legal_name_set),
    confirmMethod: me && me.has_password ? 'password' : 'email_code',
    changeHoldHours: Math.round(C.PAYOUT_CHANGE_HOLD_MS / C.HOUR),
    cooldownHours: Math.round(C.SECURITY_COOLDOWN_MS / C.HOUR),
    hasPin: pin.hasPin,
    pinLocked: pin.locked,
    blockedUntil,
    blockedUntilText: blockedUntil ? lagosDateTime(blockedUntil) : null,
    blockReason,
    owedKobo: debt,
    inflightWithdrawal: Boolean(inflight),
    limits: { minKobo: lim.min, maxKobo: lim.max, remainingTodayKobo: Math.max(0, lim.daily - used), reviewAboveKobo: lim.reviewAbove },
    payoutsEnabled: payoutsEnabled(),
  };
}

// ---- Quote (review screen) -----------------------------------------------------------------------------
function limitErrors(lim, requested, used, balance) {
  if (requested < lim.min) return new AppError(422, `The minimum withdrawal is ${naira(lim.min)}.`, 'BELOW_MINIMUM');
  if (requested > lim.max) return new AppError(422, `The most you can withdraw at once is ${naira(lim.max)}.`, 'ABOVE_MAXIMUM');
  if (used + requested > lim.daily) {
    return used >= lim.daily
      ? new AppError(422, "You've reached today's withdrawal limit. Try again tomorrow.", 'DAILY_LIMIT')
      : new AppError(422, `You can withdraw up to ${naira(lim.daily - used)} more today.`, 'DAILY_LIMIT');
  }
  if (balance < requested) return new AppError(422, `You can withdraw up to ${naira(balance)} right now.`, 'INSUFFICIENT_FUNDS');
  return null;
}

async function quote(userId, { amount, source }) {
  checkSource(source);
  const requested = toKobo(amount);
  const account = await payoutAccount(db, userId);
  const problem = accountProblem(account);
  if (problem) throw problem;
  const [lim, used, { rows: [w] }] = await Promise.all([
    limits(), usedToday(db, userId), db.query(`SELECT ${SOURCES[source]} AS bal FROM wallets WHERE user_id=$1`, [userId]),
  ]);
  const err = limitErrors(lim, requested, used, w ? Number(w.bal) : 0);
  if (err) throw err;
  const a = amountsFor(requested);
  if (!a) throw new AppError(422, `The minimum withdrawal is ${naira(lim.min)}.`, 'BELOW_MINIMUM');
  return {
    source,
    requestedKobo: requested,
    debitKobo: a.debit,
    feeKobo: a.fee,
    netKobo: a.net,
    requiresReview: a.debit > lim.reviewAbove,
    reviewAboveKobo: lim.reviewAbove,
    destination: { bankName: account.bank_name, maskedNumber: masked(account.account_last4), accountName: account.account_name },
  };
}

// ---- Ledger and history helpers ------------------------------------------------------------------------
// One row per (movement, withdrawal); returns false if that movement was already recorded.
async function ledgerOnce(c, type, w, from, to, amount) {
  if (!(amount > 0)) return true;
  const r = await c.query(
    `INSERT INTO financial_ledger(transaction_type, reference_type, reference_id, debit_account, credit_account, amount, currency)
     VALUES ($1,'wallet_withdrawal',$2,$3,$4,$5,'NGN') ON CONFLICT DO NOTHING RETURNING id`, [type, w.id, from, to, amount]);
  return r.rowCount === 1;
}
async function history(c, w, from, to, source, paystackStatus, reason) {
  await c.query(
    `INSERT INTO withdrawal_status_history(withdrawal_id, from_status, to_status, source, paystack_status, reason) VALUES ($1,$2,$3,$4,$5,$6)`,
    [w.id, from, to, source, paystackStatus || null, reason ? String(reason).slice(0, 300) : null]);
}
async function destinationOf(c, w) {
  const { rows: [a] } = await c.query('SELECT bank_name, account_last4 FROM withdrawal_accounts WHERE id=$1', [w.withdrawal_account_id]);
  return a ? `${a.bank_name} ${masked(a.account_last4)}` : 'your bank account';
}

// ---- Request (§5.2, §5.3) ------------------------------------------------------------------------------
async function request(user, { amount, source, pin }, idempotencyKey) {
  const userId = user.id;
  if (user.role === 'admin') throw new AppError(403, "Admin accounts can't make withdrawals.", 'ADMIN_NO_WITHDRAW');
  checkSource(source);
  if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) throw new AppError(400, 'A valid Idempotency-Key header is required.', 'IDEMPOTENCY_KEY');
  const existing = await findByKey(db, userId, idempotencyKey);
  if (existing) return { ...publicView(existing), repeated: true };

  await pins.check(userId, pin);                                     // exists, not locked, correct (counts)
  const u = await cooldownOf(db, userId);
  if (u.active) {
    throw new AppError(403, `Because your account details were recently changed, withdrawals are paused until ${lagosDateTime(u.withdrawals_blocked_until)}.`, 'SECURITY_COOLDOWN');
  }
  const account = await payoutAccount(db, userId);
  const problem = accountProblem(account);
  if (problem) throw problem;
  const requested = toKobo(amount);

  let created;
  try {
    created = await db.withTransaction(async (c) => {
      await c.query(`INSERT INTO wallets(user_id, currency) VALUES ($1,'NGN') ON CONFLICT (user_id) DO NOTHING`, [userId]);
      const { rows: [wallet] } = await c.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
      const again = await findByKey(c, userId, idempotencyKey);
      if (again) return { row: again, repeated: true };
      const { rows: [busy] } = await c.query(
        `SELECT 1 FROM wallet_withdrawals WHERE user_id=$1 AND provider='paystack' AND status IN ('pending','processing') LIMIT 1`, [userId]);
      if (busy) throw new AppError(409, 'You already have a withdrawal in progress. You can make another once it\'s complete.', 'WITHDRAWAL_IN_PROGRESS');
      // Re-read under the wallet lock: account, cooldown, debts and limits can't change in between.
      const acct = await payoutAccount(c, userId);
      const again2 = accountProblem(acct);
      if (again2) throw again2;
      if ((await cooldownOf(c, userId)).active) throw new AppError(403, 'Withdrawals are paused after a recent security change.', 'SECURITY_COOLDOWN');
      if (await owed(c, userId) > 0) throw new AppError(403, 'Withdrawals are paused until the amount you owe SplitRush is cleared.', 'DEBT_OUTSTANDING');
      if (wallet.status !== 'active') throw new AppError(403, 'Your wallet is frozen. Please contact support.', 'WALLET_FROZEN');
      const lim = await limits();
      const column = SOURCES[source];
      const err = limitErrors(lim, requested, await usedToday(c, userId), Number(wallet[column]));
      if (err) throw err;
      const a = amountsFor(requested);
      if (!a) throw new AppError(422, `The minimum withdrawal is ${naira(lim.min)}.`, 'BELOW_MINIMUM');
      const requiresReview = a.debit > lim.reviewAbove;
      const reference = `wd_${crypto.randomUUID().toLowerCase()}`;
      const { rows: [row] } = await c.query(
        `INSERT INTO wallet_withdrawals(user_id, wallet_id, withdrawal_account_id, amount, fee, net_amount, currency, status, reference,
                idempotency_key, source, provider, recipient_code, requires_review)
         VALUES ($1,$2,$3,$4,$5,$6,'NGN','pending',$7,$8,$9,'paystack',$10,$11) RETURNING *`,
        [userId, wallet.id, acct.id, a.debit, a.fee, a.net, reference, idempotencyKey, source, acct.recipient_code, requiresReview]);
      await c.query(`UPDATE wallets SET ${column} = ${column} - $2, reserved_balance = reserved_balance + $2, updated_at = now() WHERE id=$1`, [wallet.id, a.debit]);
      await ledgerOnce(c, 'withdrawal_reserve', row, C.ACCOUNTS.HELD, C.ACCOUNTS.PAYOUTS_RESERVED, a.debit);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
         VALUES ($1,$2,'withdrawal',$3,'NGN','pending',$4,'withdrawal',$5,$6,$7)`,
        [wallet.id, userId, a.debit, reference, row.id, requiresReview ? 'Withdrawal (under review)' : 'Withdrawal', source]);
      await history(c, row, null, 'pending', 'api', null, requiresReview ? 'requires review' : null);
      const dest = `${acct.bank_name} ${masked(acct.account_last4)}`;
      await notify(c, userId, 'withdrawal_requested',
        `${naira(a.debit)} withdrawal to ${dest} requested. If this wasn't you, change your password and contact support now.`, { withdrawalId: row.id });
      if (requiresReview) {
        await notify(c, userId, 'withdrawal_under_review',
          `Withdrawals above ${naira(lim.reviewAbove)} are checked by our team before sending. We'll notify you once your ${naira(a.debit)} withdrawal is approved.`, { withdrawalId: row.id });
        await notifyAdmins(c, 'withdrawal_review', `A withdrawal of ${naira(a.debit)} is waiting for review.`, { withdrawalId: row.id });
      }
      await audit(c, { userId, action: 'withdrawal.requested', entityType: 'wallet_withdrawal', entityId: row.id,
        details: { amount: a.debit, fee: a.fee, net: a.net, source, requires_review: requiresReview } });
      return { row, repeated: false };
    });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'wallet_withdrawals_one_inflight') {
      throw new AppError(409, 'You already have a withdrawal in progress. You can make another once it\'s complete.', 'WITHDRAWAL_IN_PROGRESS');
    }
    if (error.code === '23505' && /idempotency/.test(error.constraint || '')) {
      const row = await findByKey(db, userId, idempotencyKey);
      if (row) return { ...publicView(row), repeated: true };
    }
    throw error;
  }
  if (!created.repeated && !created.row.requires_review) {
    await send(created.row.id, 'api').catch((e) => console.error('[withdrawal] send after request', e.code || e.message));
  }
  const fresh = await findById(db, created.row.id);
  return { ...publicView(fresh), repeated: created.repeated };
}

async function findByKey(q, userId, key) {
  const { rows: [r] } = await q.query('SELECT * FROM wallet_withdrawals WHERE user_id=$1 AND idempotency_key=$2', [userId, key]);
  return r || null;
}
async function findById(q, id) {
  const { rows: [r] } = await q.query('SELECT * FROM wallet_withdrawals WHERE id=$1', [id]);
  return r || null;
}

// What the member sees (§9.1): never the recipient code or Paystack internals.
function displayStatus(w) {
  if (w.status === 'pending' && w.requires_review && w.review_decision !== 'approved') return 'under_review';
  return { pending: 'processing', processing: 'processing', successful: 'paid', failed: 'failed', reversed: 'reversed', rejected: 'not_processed' }[w.status] || w.status;
}
function publicView(w) {
  return {
    id: w.id, reference: w.reference, status: w.status, displayStatus: displayStatus(w), source: w.source,
    amountKobo: Number(w.amount), feeKobo: Number(w.fee || 0), netKobo: Number(w.net_amount || w.amount),
    createdAt: w.created_at, completedAt: w.completed_at || null,
  };
}

// ---- Sending (§5.5) ------------------------------------------------------------------------------------
async function send(withdrawalId, source = 'api') {
  if (!payoutsEnabled()) return { id: withdrawalId, sent: false, reason: 'payouts_disabled' };
  const w = await db.withTransaction(async (c) => {
    const { rows: [row] } = await c.query('SELECT * FROM wallet_withdrawals WHERE id=$1 FOR UPDATE', [withdrawalId]);
    if (!row || row.provider !== 'paystack' || row.status !== 'pending') return null;
    if (row.requires_review && row.review_decision !== 'approved') return null;
    // If the process dies mid-call, the job finds this row after the retry time and verifies first.
    await c.query(
      `UPDATE wallet_withdrawals SET attempt_count = attempt_count + 1, next_attempt_at = now() + make_interval(secs => $2), updated_at = now() WHERE id=$1`,
      [row.id, C.WITHDRAWAL_RETRY_UNCERTAIN_MS / 1000]);
    return row;
  });
  if (!w) return { id: withdrawalId, sent: false };
  const r = await paystack.initiateTransfer({ amount: Number(w.net_amount), recipient: w.recipient_code, reference: w.reference, reason: 'SplitRush withdrawal' });
  if (r.outcome === 'ok') {
    await adopt(w.id, r.data, source, { fromInitiate: true });
    return { id: w.id, sent: true };
  }
  if (r.outcome === 'refused' && /balance is not enough/i.test(r.message)) {
    // W5-A: keep the money reserved, keep 'pending', retry later with the SAME reference.
    await db.withTransaction(async (c) => {
      await c.query(
        `UPDATE wallet_withdrawals SET next_attempt_at = now() + make_interval(secs => $2), initiation_uncertain = false, updated_at = now() WHERE id=$1`,
        [w.id, C.WITHDRAWAL_RETRY_LOW_BALANCE_MS / 1000]);
      await alertOnce(c, w.id, 'paystack_balance_low', 'The Paystack balance is too low to send withdrawals. Top it up; waiting withdrawals are retried automatically.');
    });
    return { id: w.id, sent: false, reason: 'low_balance' };
  }
  if (r.outcome === 'refused') {
    // A duplicate reference or anything unclear: does Paystack already have this transfer? Adopt it.
    let v;
    try { v = await paystack.verifyTransfer(w.reference); } catch { v = null; }
    if (v && v.found) { await adopt(w.id, v.data, source); return { id: w.id, sent: true }; }
    if (!v) { await markUncertain(w.id); return { id: w.id, sent: false, reason: 'uncertain' }; }
    const badDetails = /bank code|account|recipient/i.test(r.message);
    await db.withTransaction(async (c) => {
      const { rows: [row] } = await c.query('SELECT * FROM wallet_withdrawals WHERE id=$1 FOR UPDATE', [w.id]);
      await transition(c, row, 'failed', {
        source, reason: badDetails ? 'Bank details could not be used' : 'Paystack refused the transfer',
        userNote: badDetails ? 'Please check your payout account in Settings.' : null,
      });
    });
    return { id: w.id, sent: false, reason: 'refused' };
  }
  await markUncertain(w.id);                     // timeout / 5xx: unknown; the job decides, same reference
  return { id: w.id, sent: false, reason: 'uncertain' };
}

async function markUncertain(id) {
  await db.query(
    `UPDATE wallet_withdrawals SET initiation_uncertain = true, next_attempt_at = now() + make_interval(secs => $2), updated_at = now()
      WHERE id=$1 AND status='pending'`, [id, C.WITHDRAWAL_RETRY_UNCERTAIN_MS / 1000]);
}

// At most one alert per withdrawal per WITHDRAWAL_ALERT_EVERY_MS (W8: admin bell + email).
async function alertOnce(c, withdrawalId, type, message) {
  const { rowCount } = await c.query(
    `UPDATE wallet_withdrawals SET last_alert_at = now()
      WHERE id=$1 AND (last_alert_at IS NULL OR last_alert_at < now() - make_interval(secs => $2))`, [withdrawalId, C.WITHDRAWAL_ALERT_EVERY_MS / 1000]);
  if (rowCount) await notifyAdmins(c, type, message, { withdrawalId });
}

// ---- State machine (§9) ----------------------------------------------------------------------------------
const NEXT = {
  pending: ['processing', 'failed', 'rejected'],
  processing: ['successful', 'failed', 'reversed', 'rejected'],
  successful: ['reversed'],
  failed: [], reversed: [], rejected: [],
};
const FROM_PAYSTACK = {
  pending: 'processing', received: 'processing', queued: 'processing', otp: 'processing',
  success: 'successful', failed: 'failed', abandoned: 'failed', blocked: 'failed', rejected: 'rejected', reversed: 'reversed',
};

// The ONLY function that changes a withdrawal's status. `w` must be locked FOR UPDATE by the caller.
// Returns true if the status changed. Releases money (once) on failed/reversed/rejected.
async function transition(c, w, to, { source, paystackStatus = null, reason = null, userNote = null }) {
  if (w.status === to || !NEXT[w.status] || !NEXT[w.status].includes(to)) return false;
  const from = w.status;
  const final = ['successful', 'failed', 'reversed', 'rejected'].includes(to);
  await c.query(
    `UPDATE wallet_withdrawals SET status=$2, paystack_status=COALESCE($3, paystack_status), failure_reason=COALESCE($4, failure_reason),
            completed_at = CASE WHEN $5 THEN now() ELSE completed_at END, processed_at = COALESCE(processed_at, now()),
            initiation_uncertain = false, next_attempt_at = NULL, updated_at = now() WHERE id=$1`,
    [w.id, to, paystackStatus, ['failed', 'reversed', 'rejected'].includes(to) ? reason : null, final]);
  await history(c, w, from, to, source, paystackStatus, reason);
  const dest = await destinationOf(c, w);
  if (to === 'successful') {
    if (await ledgerOnce(c, 'withdrawal_sent', w, C.ACCOUNTS.PAYOUTS_RESERVED, C.ACCOUNTS.PAYOUTS_CLEARING, Number(w.net_amount))) {
      await ledgerOnce(c, 'withdrawal_fee', w, C.ACCOUNTS.PAYOUTS_RESERVED, C.ACCOUNTS.PAYOUT_FEES, Number(w.fee));
      await c.query('UPDATE wallets SET reserved_balance = GREATEST(reserved_balance - $2, 0), updated_at = now() WHERE id=$1', [w.wallet_id, w.amount]);
    }
    await notify(c, w.user_id, 'withdrawal_paid', `${naira(w.net_amount)} has been sent to ${dest}. It may take a few minutes to reflect in your account.`, { withdrawalId: w.id });
  } else if (['failed', 'reversed', 'rejected'].includes(to)) {
    // Only an admin's reason is written for the member; Paystack's ("Paystack status: …") stays internal.
    await release(c, w, from, to, source === 'admin' ? reason : null, userNote);
  }
  w.status = to;
  return true;
}

// Returns the reserved money to the balance it came from: exactly once, guarded by the unique
// 'withdrawal_release' ledger row (duplicate webhooks, webhook vs job, failed-then-reversed).
async function release(c, w, from, to, reason, userNote) {
  const column = SOURCES[w.source] || SOURCES.spending;
  let released;
  if (from === 'successful') {
    // Reversed after success: the money had left the reservation.
    await ledgerOnce(c, 'withdrawal_fee_reversal', w, C.ACCOUNTS.PAYOUT_FEES, C.ACCOUNTS.PAYOUTS_CLEARING, Number(w.fee));
    released = await ledgerOnce(c, 'withdrawal_release', w, C.ACCOUNTS.PAYOUTS_CLEARING, C.ACCOUNTS.HELD, Number(w.amount));
    if (released) await c.query(`UPDATE wallets SET ${column} = ${column} + $2, updated_at = now() WHERE id=$1`, [w.wallet_id, w.amount]);
  } else {
    released = await ledgerOnce(c, 'withdrawal_release', w, C.ACCOUNTS.PAYOUTS_RESERVED, C.ACCOUNTS.HELD, Number(w.amount));
    if (released) {
      await c.query(`UPDATE wallets SET ${column} = ${column} + $2, reserved_balance = GREATEST(reserved_balance - $2, 0), updated_at = now() WHERE id=$1`,
        [w.wallet_id, w.amount]);
    }
  }
  if (!released) return false;
  await c.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
     VALUES ($1,$2,'withdrawal_reversal',$3,'NGN','reversed',$4,'withdrawal',$5,$6,$7) ON CONFLICT (reference) DO NOTHING`,
    [w.wallet_id, w.user_id, w.amount, `${w.reference}:release`, w.id,
      to === 'rejected' ? 'Withdrawal not processed; money returned' : 'Withdrawal not completed; money returned', w.source || 'spending']);
  const where = BALANCE_NAME[w.source] || 'balance';
  const message = to === 'rejected'
    ? `Your withdrawal of ${naira(w.amount)} wasn't processed${reason ? `: ${reason}` : ''}. The money is back in your ${where}.`
    : `Your withdrawal of ${naira(w.amount)} couldn't be completed. The money is back in your ${where}.`;
  await notify(c, w.user_id, 'withdrawal_returned', userNote ? `${message} ${userNote}` : message, { withdrawalId: w.id });
  if (to === 'reversed') await notifyAdmins(c, 'withdrawal_reversed', `A withdrawal of ${naira(w.amount)} was reversed by the bank; the money was returned to the member.`, { withdrawalId: w.id });
  return true;
}

// Applies Paystack's view of a transfer (from POST /transfer, or GET /transfer/verify after a webhook or
// in the job). Checks amount, currency and recipient against our row first: a mismatch moves no money.
async function adopt(withdrawalId, data, source, { fromInitiate = false } = {}) {
  return db.withTransaction(async (c) => {
    const { rows: [w] } = await c.query('SELECT * FROM wallet_withdrawals WHERE id=$1 FOR UPDATE', [withdrawalId]);
    if (!w || w.provider !== 'paystack') return { ignored: true };
    const paystackStatus = String(data.status || '').toLowerCase();
    let target = FROM_PAYSTACK[paystackStatus];
    if (!target) return { ignored: true };
    // The initiate response (POST /transfer) gives `recipient` as Paystack's numeric id, not our
    // RCP_ code (seen in test mode), so only verified data (recipient object) is compared.
    if (!fromInitiate) {
      const recipient = typeof data.recipient === 'string' ? data.recipient : data.recipient && data.recipient.recipient_code;
      const mismatch = (data.amount !== undefined && Number(data.amount) !== Number(w.net_amount))
        || (data.currency && data.currency !== 'NGN')
        || (data.reference && data.reference !== w.reference)
        || (recipient && recipient !== w.recipient_code);
      if (mismatch) {
        await alertOnce(c, w.id, 'withdrawal_mismatch', 'A Paystack transfer did not match its withdrawal (amount or recipient). Nothing was changed; please check it.');
        return { mismatch: true };
      }
    }
    // A 200 from POST /transfer is never final, whatever data.status says (§5.5).
    if (fromInitiate && target !== 'processing') target = 'processing';
    if (data.transfer_code && !w.transfer_code) {
      await c.query('UPDATE wallet_withdrawals SET transfer_code=$2, updated_at=now() WHERE id=$1', [w.id, String(data.transfer_code)]);
    }
    await c.query('UPDATE wallet_withdrawals SET paystack_status=$2, updated_at=now() WHERE id=$1', [w.id, paystackStatus]);
    if (paystackStatus === 'otp') {
      await alertOnce(c, w.id, 'transfer_otp', 'A withdrawal is waiting for a Paystack OTP. Turn off "Confirm transfers before sending" in the Paystack dashboard.');
    }
    // A final result for a row we never saw accepted passes through 'processing' first.
    if (w.status === 'pending' && ['successful', 'reversed'].includes(target)) {
      await transition(c, w, 'processing', { source, paystackStatus });
    }
    const reason = ['failed', 'rejected', 'reversed'].includes(target) ? `Paystack status: ${paystackStatus}` : null;
    const changed = await transition(c, w, target, { source, paystackStatus, reason });
    return { changed, status: w.status };
  });
}

// transfer.success / transfer.failed / transfer.reversed: the payload is only a hint. Matched by our
// reference, then re-verified with Paystack before anything changes. An API problem throws (retry later).
async function handleTransferEvent(data, source = 'webhook') {
  const reference = data && data.reference ? String(data.reference) : '';
  if (!/^wd_[a-z0-9_-]{13,47}$/.test(reference)) return { ignored: true };
  const { rows: [w] } = await db.query(`SELECT id FROM wallet_withdrawals WHERE reference=$1 AND provider='paystack'`, [reference]);
  if (!w) return { ignored: true };
  const v = await paystack.verifyTransfer(reference);
  if (!v.found) return { ignored: true };
  return adopt(w.id, v.data, source);
}

// ---- Reconciliation (Part 8, W9: every 10 minutes) -----------------------------------------------------
// Settles withdrawals whose webhook was late or lost, and sends what is due. Runs under the job's
// advisory lock (one instance at a time); each row is then locked by send()/adopt() themselves.
//   pending, never tried            -> send (only while PAYOUTS_ENABLED)
//   pending, tried before and due   -> Verify Transfer first: adopt Paystack's result, or (not found)
//                                      send again with the SAME reference (low balance: check first)
//   processing, quiet for 5 minutes -> Verify Transfer -> final result via transition(); still in
//                                      progress after 2h -> alert; after 24h -> "stuck" alert
async function reconcile({ batch = 20 } = {}) {
  if (!paystack.configured()) return { checked: 0 };
  const summary = { sent: 0, adopted: 0, alerts: 0, checked: 0 };
  const { rows: due } = await db.query(
    `SELECT id, attempt_count, initiation_uncertain FROM wallet_withdrawals
      WHERE provider='paystack' AND status='pending' AND (NOT requires_review OR review_decision='approved')
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      ORDER BY created_at LIMIT $1`, [batch]);
  for (const w of due) {
    summary.checked += 1;
    try {
      if (w.attempt_count === 0 && !w.initiation_uncertain) {
        if (payoutsEnabled() && (await send(w.id, 'reconcile')).sent) summary.sent += 1;
        continue;
      }
      const { rows: [row] } = await db.query('SELECT * FROM wallet_withdrawals WHERE id=$1', [w.id]);
      const v = await paystack.verifyTransfer(row.reference);           // throws when unclear: try next run
      if (v.found) { await adopt(row.id, v.data, 'reconcile'); summary.adopted += 1; continue; }
      if (!payoutsEnabled()) continue;
      const balance = await paystack.fetchBalance();
      if (balance !== null && balance < Number(row.amount)) {              // amount = net + fee
        await db.withTransaction(async (c) => {
          await c.query(`UPDATE wallet_withdrawals SET next_attempt_at = now() + make_interval(secs => $2), updated_at = now() WHERE id=$1`,
            [row.id, C.WITHDRAWAL_RETRY_LOW_BALANCE_MS / 1000]);
          await alertOnce(c, row.id, 'paystack_balance_low', 'The Paystack balance is too low to send withdrawals. Top it up; waiting withdrawals are retried automatically.');
        });
        summary.alerts += 1;
        continue;
      }
      if ((await send(row.id, 'reconcile')).sent) summary.sent += 1;
    } catch (error) {
      console.error('[withdrawals] reconcile pending', w.id, error.code || error.message);
    }
  }
  const { rows: inFlight } = await db.query(
    `SELECT id, reference, created_at FROM wallet_withdrawals
      WHERE provider='paystack' AND status='processing' AND updated_at < now() - make_interval(secs => $1)
      ORDER BY updated_at LIMIT $2`, [C.WITHDRAWAL_RECONCILE_AFTER_MS / 1000, batch]);
  for (const w of inFlight) {
    summary.checked += 1;
    try {
      const v = await paystack.verifyTransfer(w.reference);
      if (v.found) {
        const result = await adopt(w.id, v.data, 'reconcile');
        if (result.changed) { summary.adopted += 1; continue; }
      }
      const age = Date.now() - new Date(w.created_at);
      if (age > C.WITHDRAWAL_ALERT_AFTER_MS) {
        await db.withTransaction(async (c) => {
          await c.query('UPDATE wallet_withdrawals SET updated_at = now() WHERE id=$1', [w.id]);
          await alertOnce(c, w.id, age > C.WITHDRAWAL_STUCK_MS ? 'transfer_stuck' : 'transfer_slow',
            age > C.WITHDRAWAL_STUCK_MS
              ? 'A withdrawal has been processing for over 24 hours. Check it in the Paystack dashboard.'
              : `A withdrawal is still processing after ${Math.round(C.WITHDRAWAL_ALERT_AFTER_MS / C.HOUR)} hours${v.found ? '' : ' and Paystack has no record of it'}.`);
        });
        summary.alerts += 1;
      }
    } catch (error) {
      console.error('[withdrawals] reconcile processing', w.id, error.code || error.message);
    }
  }
  return summary;
}

// ---- Transfer approval URL (W4, design/WITHDRAWALS.md Part 6) --------------------------------------------
// What Paystack really sends (seen in test mode, 2026-12-05; differs from design/PAYSTACK_REFERENCE.md §7):
// a signed event { event: 'transferrequest.approval-required', data: { transfers: [ { reference, amount,
// currency, status: 'received', transfer_code, recipient: { recipientCode, ... } } ], details: { body:
// <our POST /transfer body> } } }. A flat transfer body (as the reference describes) is also understood.
// Approve only if EVERY transfer is a withdrawal we created that is still in flight, with the same amount
// (kobo), currency and recipient. Indexed lookups plus a small update; no outside calls, no emails
// (Paystack marks slow answers 'blocked'). Anything unclear is refused: the money then comes back.
const recipientOf = (r) => (typeof r === 'string' ? r : r && (r.recipient_code || r.recipientCode || r.code)) || null;
function approvalItems(body) {
  if (body && body.event === 'transferrequest.approval-required' && body.data && Array.isArray(body.data.transfers)) {
    return { items: body.data.transfers, original: body.data.details && body.data.details.body };
  }
  if (body && typeof body.reference === 'string') return { items: [body], original: null };
  return { items: [], original: null };
}
async function approvalCheck(body) {
  const { items, original } = approvalItems(body);
  if (!items.length || items.length > 20) return { approved: false, reason: items.length ? 'too many transfers' : 'no transfer in the request' };
  const seen = [];
  let reason = null;
  for (const t of items) {
    const reference = t && typeof t.reference === 'string' ? t.reference : '';
    if (!/^wd_[a-z0-9_-]{13,47}$/.test(reference)) { reason = 'unknown reference'; break; }
    const { rows: [w] } = await db.query(
      `SELECT id, provider, status, net_amount, recipient_code FROM wallet_withdrawals WHERE reference=$1`, [reference]);
    if (w) seen.push(w.id);
    const recipient = recipientOf(t.recipient);
    if (!w || w.provider !== 'paystack') reason = 'unknown reference';
    else if (!['pending', 'processing'].includes(w.status)) reason = `withdrawal is ${w.status}`;
    else if (!Number.isInteger(Number(t.amount)) || Number(t.amount) !== Number(w.net_amount)) reason = 'amount mismatch';
    else if (t.currency && t.currency !== 'NGN') reason = 'currency mismatch';
    else if (!recipient || recipient !== w.recipient_code) reason = 'recipient mismatch';
    // The original request Paystack is about to carry out must say the same (single transfers only).
    else if (original && items.length === 1 && (original.reference !== reference || Number(original.amount) !== Number(w.net_amount)
      || recipientOf(original.recipient) !== w.recipient_code)) reason = 'request mismatch';
    if (reason) break;
  }
  const approved = !reason;
  if (seen.length) {
    await db.query('UPDATE wallet_withdrawals SET approval_checked_at=now(), approval_result=$2 WHERE id = ANY($1)',
      [seen, approved ? 'approved' : 'rejected']).catch(() => {});
  }
  return { approved, reason: reason || 'matches the withdrawal' };
}

// ---- Admin review of large withdrawals (§5.7) ----------------------------------------------------------
async function review(adminId, withdrawalId, action, reason) {
  const result = await db.withTransaction(async (c) => {
    const { rows: [w] } = await c.query('SELECT * FROM wallet_withdrawals WHERE id=$1 FOR UPDATE', [withdrawalId]);
    if (!w || w.provider !== 'paystack') throw new AppError(404, 'Withdrawal not found');
    if (w.status !== 'pending' || !w.requires_review || w.review_decision) throw new AppError(409, 'This withdrawal is not waiting for review', 'NOT_PENDING');
    if (action === 'approve') {
      await c.query(`UPDATE wallet_withdrawals SET review_decision='approved', reviewed_by=$2, reviewed_at=now(), review_note=$3, updated_at=now() WHERE id=$1`,
        [w.id, adminId, reason || null]);
      await notify(c, w.user_id, 'withdrawal_approved', `Your withdrawal of ${naira(w.amount)} was approved and is being sent.`, { withdrawalId: w.id });
    } else {
      await c.query(`UPDATE wallet_withdrawals SET review_decision='rejected', reviewed_by=$2, reviewed_at=now(), review_note=$3, updated_at=now() WHERE id=$1`,
        [w.id, adminId, reason]);
      await transition(c, w, 'rejected', { source: 'admin', reason });
    }
    await audit(c, { userId: adminId, action: `withdrawal.review_${action}`, entityType: 'wallet_withdrawal', entityId: w.id, details: { amount: w.amount, reason: reason || null } });
    return { id: w.id, decision: action };
  });
  if (action === 'approve') await send(withdrawalId, 'admin').catch((e) => console.error('[withdrawal] send after approval', e.code || e.message));
  return result;
}

// ---- History (§10.3) ------------------------------------------------------------------------------------
async function list(userId, limit = 50) {
  const { rows } = await db.query(
    `SELECT w.*, a.bank_name, a.account_last4 FROM wallet_withdrawals w JOIN withdrawal_accounts a ON a.id = w.withdrawal_account_id
      WHERE w.user_id=$1 ORDER BY w.created_at DESC LIMIT $2`, [userId, limit]);
  return rows.map((w) => ({ ...publicView(w), destination: `${w.bank_name} ${masked(w.account_last4)}` }));
}

module.exports = {
  transferFee, amountsFor, limits, status, quote, request, send, transition, adopt, handleTransferEvent, approvalCheck, review, list, reconcile,
  publicView, displayStatus, NEXT, FROM_PAYSTACK, alertOnce,
};

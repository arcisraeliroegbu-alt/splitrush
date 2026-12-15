// Withdrawals, paid by hand (design/WITHDRAWALS.md v2.0). A member asks for a withdrawal from ONE
// balance (Earnings or Spending); the money moves to "Frozen" (wallets.reserved_balance) at once. The
// owner pays it from the business bank, then approves it in admin with the bank's transfer reference.
// Nothing is sent automatically; Paystack is used only for the bank list and account-name lookup.
//
// Money is kobo integers only. The browser sends a whole-naira amount, the balance, the PIN and an
// idempotency key; everything else (limits, destination, balances) is decided here.
//
// Statuses (provider 'manual'):  requested -> completed | rejected,  completed -> failed
//   request   available -> frozen        ledger withdrawal_reserve  (HELD -> PAYOUTS_RESERVED)
//   approve   frozen -> paid out         ledger withdrawal_sent     (PAYOUTS_RESERVED -> PAYOUTS_CLEARING)
//   reject    frozen -> available        ledger withdrawal_release  (PAYOUTS_RESERVED -> HELD)
//   failed    paid out -> available      ledger withdrawal_failed_return (PAYOUTS_CLEARING -> HELD)
// Each movement is written at most once per withdrawal (unique ledger index); every decision locks the
// row and only acts from the right status, so a second click does nothing. Older Flutterwave/Paystack
// rows are history only.
const crypto = require('crypto');
const db = require('../config/database');
const C = require('../config/constants');
const { SITE } = require('../config/site');
const { getSetting } = require('../config/settings');
const pins = require('./pinService');
const payoutAccounts = require('./payoutAccountService');
const { notify, notifyAdmins } = require('./notificationService');
const { audit } = require('../utils/audit');
const { AppError } = require('../utils/errors');
const { lagosDateTime } = require('../utils/dates');

const requestsOpen = () => process.env.PAYOUTS_ENABLED === 'true';      // the owner's on/off switch
const SOURCES = { earnings: 'earnings_balance', spending: 'available_balance' };
const BALANCE_NAME = { earnings: 'Earnings balance', spending: 'Spending balance' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const masked = (last4) => `******${last4}`;
const TODAY_START = "(date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')";
const OPEN = ['requested', 'pending', 'processing'];
const REJECT_REASONS = ['Bank account issue', 'Suspected fraud', 'Account under review', 'Other'];

// ---- Limits (M2, M3) ------------------------------------------------------------------------------------
async function limits() {
  const [min, max, daily] = await Promise.all([getSetting('min_payout'), getSetting('max_withdrawal'), getSetting('daily_withdrawal_limit')]);
  return { min: Number(min), max: Number(max), daily: Number(daily) };
}
async function usedToday(q, userId) {
  const { rows: [r] } = await q.query(
    `SELECT COALESCE(sum(amount),0)::bigint AS n FROM wallet_withdrawals
      WHERE user_id=$1 AND status IN ('requested','completed','pending','processing','successful') AND created_at >= ${TODAY_START}`, [userId]);
  return Number(r.n);
}
function toKobo(amount) {
  if (!Number.isInteger(amount) || amount <= 0) throw new AppError(422, 'Enter a whole naira amount.', 'AMOUNT_INVALID');
  return amount * 100;
}
function checkSource(source) {
  if (!SOURCES[source]) throw new AppError(422, 'Choose which balance to withdraw from.', 'SOURCE_INVALID');
  return source;
}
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

// ---- The account withdrawals are paid into ----------------------------------------------------------------
async function payoutAccount(q, userId) {
  const { rows: [a] } = await q.query(
    `SELECT *, withdrawals_enabled_at > now() AS on_hold FROM withdrawal_accounts WHERE user_id=$1 AND is_active`, [userId]);
  return a || null;
}
function accountProblem(a) {
  if (!a) return new AppError(404, 'Add a bank account to withdraw.', 'NO_PAYOUT_ACCOUNT');
  if (a.status === 'pending_review') return new AppError(403, "Your bank account is being checked. You can withdraw once it's approved.", 'PAYOUT_ACCOUNT_NOT_VERIFIED');
  if (a.status !== 'verified') return new AppError(403, 'Add a bank account in your own name to withdraw.', 'PAYOUT_ACCOUNT_NOT_VERIFIED');
  if (a.on_hold) return new AppError(403, `Your new bank account will be usable from ${lagosDateTime(a.withdrawals_enabled_at)}.`, 'ACCOUNT_COOLING_OFF');
  return null;
}
async function userOf(q, userId) {
  const { rows: [u] } = await q.query(
    `SELECT role, legal_name IS NOT NULL AS legal_name_set, password_hash IS NOT NULL AS has_password, withdrawals_blocked_until, withdrawals_blocked_until > now() AS cooling
       FROM users WHERE id=$1`, [userId]);
  return u;
}
async function owed(q, userId) {
  const { rows: [o] } = await q.query(
    `SELECT COALESCE(sum(amount - recovered_amount),0)::bigint AS n FROM sharer_debts WHERE owner_id=$1 AND status IN ('open','pending')`, [userId]);
  return Number(o.n);
}
const destination = (a) => ({ bankName: a.bank_name, maskedNumber: masked(a.account_last4), accountName: a.account_name });

// ---- What the wallet page and the Withdraw window show (§4) -------------------------------------------------
// canWithdraw + the first reason it can't (shown under the disabled Withdraw button). Every rule is
// checked again when a withdrawal is confirmed.
async function status(userId) {
  await payoutAccounts.activateDue(userId);                       // switch-over on read (§5)
  const [{ rows: [w] }, account, waiting, rejected, pin, user, debt, lim, used, { rows: [open] }, { rows: [held] }] = await Promise.all([
    db.query('SELECT available_balance, earnings_balance, pending_balance, reserved_balance FROM wallets WHERE user_id=$1', [userId]),
    payoutAccount(db, userId),
    payoutAccounts.pendingChange(userId),
    payoutAccounts.lastRejected(userId),
    pins.state(userId),
    userOf(db, userId),
    owed(db, userId),
    limits(),
    usedToday(db, userId),
    db.query(`SELECT id, amount, created_at FROM wallet_withdrawals WHERE user_id=$1 AND status = ANY($2) LIMIT 1`, [userId, OPEN]),
    db.query(`SELECT COALESCE(sum(owner_amount),0)::bigint AS n FROM protected_funds WHERE owner_id=$1 AND status IN ('disputed','on_hold')`, [userId]),
  ]);
  const earnings = w ? Number(w.earnings_balance) : 0;
  const spending = w ? Number(w.available_balance) : 0;
  const problem = accountProblem(account);
  let reason = null;
  let reasonText = null;
  const block = (code, text) => { if (!reason) { reason = code; reasonText = text; } };
  if (user.role === 'admin') block('admin', "Admin accounts can't make withdrawals.");
  if (!requestsOpen()) block('paused', 'Withdrawals are paused at the moment. Please try again later.');
  if (open) block('open_request', `Your withdrawal of ${naira(open.amount)} is waiting to be paid. You can ask for another once it's done.`);
  if (problem) block(problem.code === 'ACCOUNT_COOLING_OFF' ? 'account_waiting' : (account ? 'account_review' : 'no_account'), problem.message);
  if (pin.locked) block('pin_locked', 'Your withdrawal PIN is locked. Reset it in Settings to continue.');
  if (user.cooling) block('security_change', `Because your account details were recently changed, withdrawals are paused until ${lagosDateTime(user.withdrawals_blocked_until)}.`);
  if (debt > 0) block('debt', `Withdrawals are paused until the ${naira(debt)} you owe SplitRush is cleared.`);
  if (lim.daily - used < lim.min) block('daily_limit', "You've reached today's withdrawal limit. Try again tomorrow.");
  if (Math.max(earnings, spending) < lim.min) block('below_minimum', `The minimum withdrawal is ${naira(lim.min)}.`);
  return {
    availableBalanceKobo: earnings,                                  // Earnings balance (withdrawable)
    spendingBalanceKobo: spending,
    pendingEarningsKobo: w ? Number(w.pending_balance) : 0,          // never withdrawable
    frozenKobo: (w ? Number(w.reserved_balance) : 0) + Number(held.n),  // requested withdrawals + earnings held by a case or SplitRush
    withdrawalFrozenKobo: w ? Number(w.reserved_balance) : 0,
    payoutAccount: account ? {
      ...destination(account), last4: account.account_last4, status: account.status, ready: !problem,
      usableFrom: account.withdrawals_enabled_at, usableFromText: lagosDateTime(account.withdrawals_enabled_at), since: account.created_at,
    } : null,
    payoutChange: waiting ? { bankName: waiting.bankName, maskedNumber: waiting.maskedNumber, accountName: waiting.accountName,
      status: waiting.status, usableFromText: waiting.availableFromText } : null,
    rejectedAccount: !account && rejected ? { bankName: rejected.bankName, maskedNumber: rejected.maskedNumber, reason: rejected.reason } : null,
    legalNameSet: Boolean(user.legal_name_set),
    confirmMethod: 'email_code',                                     // adding a bank account always uses an emailed code
    pinConfirmMethod: user.has_password ? 'password' : 'email_code', // setting a first PIN: password, or a code for Google-only
    accountWaitHours: Math.round(C.NEW_ACCOUNT_WAIT_MS / C.HOUR),
    hasPin: pin.hasPin,
    pinLocked: pin.locked,
    owedKobo: debt,
    openWithdrawal: open ? { id: open.id, amountKobo: Number(open.amount) } : null,
    limits: { minKobo: lim.min, maxKobo: lim.max, remainingTodayKobo: Math.max(0, lim.daily - used) },
    feeKobo: 0,                                                      // M4 = A: SplitRush pays the bank fee
    payoutTimeText: SITE.payoutTimeText,
    requestsOpen: requestsOpen(),
    canWithdraw: !reason,
    blockReason: reason,
    blockReasonText: reasonText,
  };
}

// ---- Review screen (§7 Screen B) ------------------------------------------------------------------------
async function quote(userId, { amount, source }) {
  checkSource(source);
  const requested = toKobo(amount);
  await payoutAccounts.activateDue(userId);
  const account = await payoutAccount(db, userId);
  const problem = accountProblem(account);
  if (problem) throw problem;
  const [lim, used, { rows: [w] }] = await Promise.all([
    limits(), usedToday(db, userId), db.query(`SELECT ${SOURCES[source]} AS bal FROM wallets WHERE user_id=$1`, [userId]),
  ]);
  const err = limitErrors(lim, requested, used, w ? Number(w.bal) : 0);
  if (err) throw err;
  return { source, amountKobo: requested, feeKobo: 0, payoutKobo: requested, destination: destination(account), payoutTimeText: SITE.payoutTimeText };
}

// ---- Helpers ------------------------------------------------------------------------------------------------
async function ledgerOnce(c, type, w, from, to, amount) {
  const r = await c.query(
    `INSERT INTO financial_ledger(transaction_type, reference_type, reference_id, debit_account, credit_account, amount, currency)
     VALUES ($1,'wallet_withdrawal',$2,$3,$4,$5,'NGN') ON CONFLICT DO NOTHING RETURNING id`, [type, w.id, from, to, amount]);
  return r.rowCount === 1;
}
async function history(c, w, from, to, { source = 'admin', changedBy = null, reason = null } = {}) {
  await c.query(
    `INSERT INTO withdrawal_status_history(withdrawal_id, from_status, to_status, source, changed_by, reason) VALUES ($1,$2,$3,$4,$5,$6)`,
    [w.id, from, to, source, changedBy, reason ? String(reason).slice(0, 300) : null]);
}
async function findByKey(q, userId, key) {
  const { rows: [r] } = await q.query('SELECT * FROM wallet_withdrawals WHERE user_id=$1 AND idempotency_key=$2', [userId, key]);
  return r || null;
}
async function lockIn(c, id, from) {
  const { rows: [w] } = await c.query('SELECT * FROM wallet_withdrawals WHERE id=$1 FOR UPDATE', [id]);
  if (!w || w.provider !== 'manual') throw new AppError(404, 'Withdrawal not found');
  return w.status === from ? w : null;                             // anything else: already decided, do nothing
}
const label = (w) => `${w.bank_name} ${masked(w.account_last4)}`;

// ---- Request (§7, one transaction) --------------------------------------------------------------------------
async function request(user, { amount, source, pin }, idempotencyKey) {
  const userId = user.id;
  if (user.role === 'admin') throw new AppError(403, "Admin accounts can't make withdrawals.", 'ADMIN_NO_WITHDRAW');
  checkSource(source);
  if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) throw new AppError(400, 'A valid Idempotency-Key header is required.', 'IDEMPOTENCY_KEY');
  const existing = await findByKey(db, userId, idempotencyKey);
  if (existing) return { ...publicView(existing), repeated: true };
  if (!requestsOpen()) throw new AppError(403, 'Withdrawals are paused at the moment. Please try again later.', 'WITHDRAWALS_PAUSED');

  await pins.check(userId, pin);                                   // exists, not locked, correct (wrong tries count)
  const u = await userOf(db, userId);
  if (u.cooling) {
    throw new AppError(403, `Because your account details were recently changed, withdrawals are paused until ${lagosDateTime(u.withdrawals_blocked_until)}.`, 'SECURITY_COOLDOWN');
  }
  await payoutAccounts.activateDue(userId);
  const requested = toKobo(amount);

  let created;
  try {
    created = await db.withTransaction(async (c) => {
      await c.query(`INSERT INTO wallets(user_id, currency) VALUES ($1,'NGN') ON CONFLICT (user_id) DO NOTHING`, [userId]);
      const { rows: [wallet] } = await c.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
      const again = await findByKey(c, userId, idempotencyKey);
      if (again) return { row: again, repeated: true };
      const { rows: [busy] } = await c.query('SELECT 1 FROM wallet_withdrawals WHERE user_id=$1 AND status = ANY($2) LIMIT 1', [userId, OPEN]);
      if (busy) throw new AppError(409, "You already have a withdrawal waiting to be paid. You can ask for another once it's done.", 'WITHDRAWAL_IN_PROGRESS');
      // Re-read under the wallet lock: account, cooldown, debts and limits can't change in between.
      const acct = await payoutAccount(c, userId);
      const problem = accountProblem(acct);
      if (problem) throw problem;
      if ((await userOf(c, userId)).cooling) throw new AppError(403, 'Withdrawals are paused after a recent security change.', 'SECURITY_COOLDOWN');
      if (await owed(c, userId) > 0) throw new AppError(403, 'Withdrawals are paused until the amount you owe SplitRush is cleared.', 'DEBT_OUTSTANDING');
      if (wallet.status !== 'active') throw new AppError(403, 'Your wallet is frozen. Please contact support.', 'WALLET_FROZEN');
      const column = SOURCES[source];
      const err = limitErrors(await limits(), requested, await usedToday(c, userId), Number(wallet[column]));
      if (err) throw err;
      const reference = `wd_${crypto.randomUUID().toLowerCase()}`;
      const { rows: [row] } = await c.query(
        `INSERT INTO wallet_withdrawals(user_id, wallet_id, withdrawal_account_id, amount, fee, net_amount, currency, status, reference,
                idempotency_key, source, provider, bank_name, bank_code, account_name, account_last4)
         VALUES ($1,$2,$3,$4,0,$4,'NGN','requested',$5,$6,$7,'manual',$8,$9,$10,$11) RETURNING *`,
        [userId, wallet.id, acct.id, requested, reference, idempotencyKey, source, acct.bank_name, acct.bank_code, acct.account_name, acct.account_last4]);
      await c.query(`UPDATE wallets SET ${column} = ${column} - $2, reserved_balance = reserved_balance + $2, updated_at = now() WHERE id=$1`, [wallet.id, requested]);
      await ledgerOnce(c, 'withdrawal_reserve', row, C.ACCOUNTS.HELD, C.ACCOUNTS.PAYOUTS_RESERVED, requested);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
         VALUES ($1,$2,'withdrawal',$3,'NGN','successful',$4,'withdrawal',$5,'Withdrawal requested',$6)`,
        [wallet.id, userId, requested, reference, row.id, source]);
      await history(c, row, null, 'requested', { source: 'api', changedBy: userId });
      await audit(c, { userId, action: 'withdrawal.requested', entityType: 'wallet_withdrawal', entityId: row.id,
        details: { amount: requested, source, bank_name: acct.bank_name, last4: acct.account_last4 } });
      await notify(c, userId, 'withdrawal_requested',
        `Withdrawal of ${naira(requested)} to ${label(row)} requested. Withdrawals are paid ${SITE.payoutTimeText}. If this wasn't you, contact support now.`,
        { withdrawalId: row.id });
      await notifyAdmins(c, 'withdrawal_to_pay', `A withdrawal of ${naira(requested)} is waiting to be paid.`, { withdrawalId: row.id });
      return { row, repeated: false };
    });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'wallet_withdrawals_one_open') {
      throw new AppError(409, "You already have a withdrawal waiting to be paid. You can ask for another once it's done.", 'WITHDRAWAL_IN_PROGRESS');
    }
    if (error.code === '23505' && /idempotency/.test(error.constraint || '')) {
      const row = await findByKey(db, userId, idempotencyKey);
      if (row) return { ...publicView(row), repeated: true };
    }
    throw error;
  }
  return { ...publicView(created.row), repeated: created.repeated };
}

// ---- Admin decisions (§8.3–8.5) -----------------------------------------------------------------------------
// Approve AFTER paying from the business bank: needs the bank's transfer reference.
async function approve(adminId, id, { bankReference, note }) {
  const ref = String(bankReference || '').trim();
  if (ref.length < 3) throw new AppError(422, "Enter the bank's transfer reference.", 'REFERENCE_REQUIRED');
  return db.withTransaction(async (c) => {
    const w = await lockIn(c, id, 'requested');
    if (!w) return { id, changed: false };
    await c.query(
      `UPDATE wallet_withdrawals SET status='completed', bank_reference=$2, review_note=$3, reviewed_by=$4, reviewed_at=now(),
              completed_at=now(), processed_at=now(), updated_at=now() WHERE id=$1`, [w.id, ref.slice(0, 100), note || null, adminId]);
    if (await ledgerOnce(c, 'withdrawal_sent', w, C.ACCOUNTS.PAYOUTS_RESERVED, C.ACCOUNTS.PAYOUTS_CLEARING, Number(w.amount))) {
      await c.query('UPDATE wallets SET reserved_balance = GREATEST(reserved_balance - $2, 0), updated_at = now() WHERE id=$1', [w.wallet_id, w.amount]);
    }
    await history(c, w, 'requested', 'completed', { changedBy: adminId, reason: note });
    await audit(c, { userId: adminId, action: 'withdrawal.approved', entityType: 'wallet_withdrawal', entityId: w.id,
      details: { owner: w.user_id, amount: Number(w.amount), bank_reference: ref, note: note || null } });
    await notify(c, w.user_id, 'withdrawal_paid',
      `${naira(w.amount)} has been sent to your ${w.bank_name} account ${masked(w.account_last4)}. Reference: ${ref}.`, { withdrawalId: w.id });
    return { id: w.id, changed: true, status: 'completed' };
  });
}

async function reject(adminId, id, { reason, note }) {
  if (!REJECT_REASONS.includes(reason)) throw new AppError(422, 'Choose a reason from the list.', 'REASON_REQUIRED');
  if (reason === 'Other' && !(note && note.trim().length >= 5)) throw new AppError(422, 'Add a short note when the reason is "Other".', 'NOTE_REQUIRED');
  return db.withTransaction(async (c) => {
    const w = await lockIn(c, id, 'requested');
    if (!w) return { id, changed: false };
    await c.query(
      `UPDATE wallet_withdrawals SET status='rejected', reject_reason=$2, review_note=$3, reviewed_by=$4, reviewed_at=now(), processed_at=now(), updated_at=now()
        WHERE id=$1`, [w.id, reason, note || null, adminId]);
    await returnMoney(c, w, 'withdrawal_release', C.ACCOUNTS.PAYOUTS_RESERVED, true, 'Withdrawal not paid; money returned');
    await history(c, w, 'requested', 'rejected', { changedBy: adminId, reason: note ? `${reason}: ${note}` : reason });
    await audit(c, { userId: adminId, action: 'withdrawal.rejected', entityType: 'wallet_withdrawal', entityId: w.id,
      details: { owner: w.user_id, amount: Number(w.amount), reason, note: note || null } });
    await notify(c, w.user_id, 'withdrawal_rejected',
      `Your withdrawal of ${naira(w.amount)} wasn't paid: ${reason}${note ? ` (${note})` : ''}. Your money is back in your ${BALANCE_NAME[w.source] || 'balance'}.`,
      { withdrawalId: w.id });
    return { id: w.id, changed: true, status: 'rejected' };
  });
}

// Only after confirming the payment came back to the business account (§8.5).
async function markFailed(adminId, id, { reason, reversalReference }) {
  const why = String(reason || '').trim();
  const ref = String(reversalReference || '').trim();
  if (why.length < 5) throw new AppError(422, 'Say why the payment failed.', 'REASON_REQUIRED');
  if (ref.length < 3) throw new AppError(422, "Enter the bank's reversal reference.", 'REFERENCE_REQUIRED');
  return db.withTransaction(async (c) => {
    const w = await lockIn(c, id, 'completed');
    if (!w) return { id, changed: false };
    await c.query(
      `UPDATE wallet_withdrawals SET status='failed', failure_reason=$2, failure_reference=$3, failed_at=now(), updated_at=now() WHERE id=$1`,
      [w.id, why.slice(0, 300), ref.slice(0, 100)]);
    await returnMoney(c, w, 'withdrawal_failed_return', C.ACCOUNTS.PAYOUTS_CLEARING, false, 'Withdrawal returned by the bank; money returned');
    await history(c, w, 'completed', 'failed', { changedBy: adminId, reason: why });
    await audit(c, { userId: adminId, action: 'withdrawal.failed', entityType: 'wallet_withdrawal', entityId: w.id,
      details: { owner: w.user_id, amount: Number(w.amount), reason: why, reversal_reference: ref } });
    await notify(c, w.user_id, 'withdrawal_failed',
      `The payment of ${naira(w.amount)} to ${label(w)} was returned by the bank. Your money is back in your ${BALANCE_NAME[w.source] || 'balance'}.`,
      { withdrawalId: w.id });
    return { id: w.id, changed: true, status: 'failed' };
  });
}

// Back to the balance it came from, exactly once (unique ledger row per withdrawal and type).
async function returnMoney(c, w, type, fromAccount, fromFrozen, description) {
  if (!(await ledgerOnce(c, type, w, fromAccount, C.ACCOUNTS.HELD, Number(w.amount)))) return false;
  const column = SOURCES[w.source] || SOURCES.spending;
  await c.query(
    `UPDATE wallets SET ${column} = ${column} + $2${fromFrozen ? ', reserved_balance = GREATEST(reserved_balance - $2, 0)' : ''}, updated_at = now() WHERE id=$1`,
    [w.wallet_id, w.amount]);
  await c.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
     VALUES ($1,$2,'withdrawal_reversal',$3,'NGN','successful',$4,'withdrawal',$5,$6,$7) ON CONFLICT (reference) DO NOTHING`,
    [w.wallet_id, w.user_id, w.amount, `${w.reference}:${type}`, w.id, description, w.source || 'spending']);
  return true;
}

// ---- What members see -----------------------------------------------------------------------------------
// Older automated rows are shown with the closest manual status.
function displayStatus(w) {
  return ({ requested: 'requested', completed: 'completed', rejected: 'rejected', failed: 'failed', successful: 'completed', reversed: 'failed',
    pending: 'requested', processing: 'requested', pending_review: 'requested', approved: 'requested', uncertain: 'requested', cancelled: 'rejected' })[w.status] || w.status;
}
function publicView(w) {
  const display = displayStatus(w);
  return {
    id: w.id, reference: w.reference, status: w.status, displayStatus: display, source: w.source,
    amountKobo: Number(w.amount), feeKobo: Number(w.fee || 0), payoutKobo: Number(w.net_amount || w.amount),
    bankReference: display === 'completed' || display === 'failed' ? w.bank_reference || null : null,
    rejectReason: display === 'rejected' ? w.reject_reason || null : null,
    createdAt: w.created_at, completedAt: w.completed_at || null,
  };
}
async function list(userId, limit = 50) {
  const { rows } = await db.query(
    `SELECT w.*, COALESCE(w.bank_name, a.bank_name) AS dest_bank, COALESCE(w.account_last4, a.account_last4) AS dest_last4
       FROM wallet_withdrawals w JOIN withdrawal_accounts a ON a.id = w.withdrawal_account_id
      WHERE w.user_id=$1 ORDER BY w.created_at DESC LIMIT $2`, [userId, limit]);
  return rows.map((w) => ({ ...publicView(w), bankName: w.dest_bank, destination: `${w.dest_bank} ${masked(w.dest_last4)}` }));
}

// ---- Admin list and CSV (§8.1, §8.2): full account numbers, decrypted on the server for admins only ----
const TABS = { requested: ['requested'], completed: ['completed'], rejected: ['rejected'], failed: ['failed'] };
const maskEmail = (email) => { const [l, d] = String(email || '').split('@'); return d ? `${l.slice(0, 1)}***@${d}` : ''; };
async function adminList(tab = 'requested') {
  const statuses = TABS[tab] || TABS.requested;
  const { rows } = await db.query(
    `SELECT w.*, a.account_number_enc, a.account_number_nonce, a.account_number_tag, a.account_number_key_version, a.account_number,
            a.created_at AS account_added_at, a.created_at > now() - interval '7 days' AS new_account,
            u.full_name, u.legal_name, u.email, u.account_status,
            (u.credentials_changed_at > now() - interval '7 days'
              OR EXISTS (SELECT 1 FROM audit_logs l WHERE l.user_id = w.user_id AND l.created_at > now() - interval '7 days'
                           AND l.action IN ('settings.legal_name.changed','settings.email_change.completed','withdrawal_pin.reset','payout_account.changed'))
            ) AS recent_security_change
       FROM wallet_withdrawals w JOIN withdrawal_accounts a ON a.id = w.withdrawal_account_id JOIN users u ON u.id = w.user_id
      WHERE w.provider = 'manual' AND w.status = ANY($1)
      ORDER BY ${tab === 'requested' || !TABS[tab] ? 'w.created_at ASC' : 'COALESCE(w.reviewed_at, w.created_at) DESC'} LIMIT 300`, [statuses]);
  return rows.map((r) => {
    let accountNumber = null;
    try { accountNumber = payoutAccounts.accountNumberFor(r); } catch { accountNumber = null; }   // never break the page
    return {
      id: r.id, userId: r.user_id, reference: r.reference, status: r.status, source: r.source, createdAt: r.created_at,
      accountStatus: r.account_status, displayName: r.full_name, legalName: r.legal_name, email: maskEmail(r.email),
      amountKobo: Number(r.amount), payoutKobo: Number(r.net_amount), bankName: r.bank_name, bankCode: r.bank_code,
      accountName: r.account_name, last4: r.account_last4, accountNumber,
      accountAddedAt: r.account_added_at, newAccount: r.new_account, recentSecurityChange: r.recent_security_change,
      bankReference: r.bank_reference, rejectReason: r.reject_reason, note: r.review_note, decidedAt: r.reviewed_at,
      failureReason: r.failure_reason, failureReference: r.failure_reference,
    };
  });
}
// Spreadsheet-safe cells: quoted, and a leading = + - @ can't start a formula.
const csvCell = (v) => { const s = String(v ?? ''); return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; };
async function exportRequested(adminId) {
  const rows = await adminList('requested');
  const lines = [['Reference', 'Name', 'Bank', 'Bank code', 'Account number', 'Amount (NGN)'].map(csvCell).join(',')];
  rows.forEach((r) => lines.push([r.reference, r.accountName, r.bankName, r.bankCode, r.accountNumber || 'UNREADABLE',
    (r.payoutKobo / 100).toFixed(2)].map(csvCell).join(',')));
  await audit(db, { userId: adminId, action: 'withdrawal.export', entityType: 'wallet_withdrawal', entityId: null,
    details: { count: rows.length, total_kobo: rows.reduce((a, r) => a + r.payoutKobo, 0) } });
  return { csv: `${lines.join('\r\n')}\r\n`, count: rows.length };
}

module.exports = {
  limits, status, quote, request, approve, reject, markFailed, list, adminList, exportRequested,
  publicView, displayStatus, REJECT_REASONS,
};

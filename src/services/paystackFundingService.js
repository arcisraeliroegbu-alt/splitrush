// Wallet top-ups through Paystack Dedicated Virtual Accounts (one reusable account number per user).
//
// Account lifecycle (paystack_accounts):
//   queued     a user on the current Terms with a phone number needs an account (signup, the Google
//              phone step, or the first Fund Wallet). Registration never waits for Paystack.
//   requesting claimed by one worker (an atomic UPDATE), which calls POST /dedicated_account/assign.
//   requested  Paystack accepted the request; the account arrives by webhook. If the webhook is missed,
//              the job reads the customer record instead.
//   active     account number, bank and name are stored and shown in the Fund Wallet modal.
//   failed     retried with back-off; admins are told when retries run out.
//
// Deposits: a charge.success webhook on the dedicated_nuban channel only triggers a check. The money
// effect comes from GET /transaction/verify (status success, NGN, positive kobo amount), the account
// that received it, and one insert keyed by Paystack's transaction id, so a repeated webhook or a
// requery can never credit twice. Whatever arrives is credited while the wallet stays within
// ₦50,000; otherwise the WHOLE deposit is held for an admin on /admin/money. SplitRush absorbs the fee.
const db = require('../config/database');
const paystack = require('../config/paystack');
const C = require('../config/constants');
const ledger = require('./ledgerService');
const { AppError } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { notify, notifyAdmins } = require('./notificationService');

const MIN_DEPOSIT = 100000;                  // ₦1,000 (the amount screen; a smaller transfer is still credited)
const MAX_DEPOSIT = 5000000;                 // ₦50,000
const MAX_ATTEMPTS = 6;
const RETRY_DELAYS_MS = [1, 5, 30, 120, 720].map((m) => m * C.MIN);
const CHECK_EVERY_MS = 2 * C.MIN;            // how often a 'requested' account is looked up if no webhook came
const REQUEST_TIMEOUT_MS = 30 * C.MIN;       // after this, a request with no account is retried
const STALE_CLAIM_MS = 10 * C.MIN;           // a 'requesting' claim older than this was interrupted
const REQUERY_EVERY_MS = 10 * C.MIN;         // Paystack's limit: one requery per account every 10 minutes
const PHONE = /^\+234[1-9][0-9]{9}$/;
const DEDICATED_CHANNEL = 'dedicated_nuban';
const ASSIGN_SUCCESS = ['dedicatedaccount.assign.success', 'assigndedicatedaccount.success'];  // docs use both names
const ASSIGN_FAILED = ['dedicatedaccount.assign.failed', 'assigndedicatedaccount.failed'];

const enabled = () => process.env.PAYMENT_PROVIDER === 'paystack';
const preferredBank = () => process.env.PAYSTACK_DVA_PREFERRED_BANK || '';
const wallets = () => require('./walletService');   // lazy: walletService also uses this module

const termsCurrent = (user) => user.terms_version === C.TERMS_VERSION;
function splitName(user) {
  const parts = String(user.full_name || '').trim().split(/\s+/).filter(Boolean);
  return {
    firstName: user.first_name || parts[0] || 'SplitRush',
    lastName: user.last_name || parts.slice(1).join(' ') || 'Customer',
  };
}

// ---- Account requests -------------------------------------------------------------------------------

// Adds the account request for a user who is ready (current Terms + phone). Safe to call repeatedly.
// Returns the account row id when one exists (new or old), else null. `client` may be a transaction.
async function queueAccount(client, userId) {
  if (!enabled() || !preferredBank()) return null;
  const { rows: [user] } = await client.query('SELECT id, email, phone, terms_version FROM users WHERE id=$1', [userId]);
  if (!user || !user.phone || !termsCurrent(user)) return null;
  const { rows: [row] } = await client.query(
    `INSERT INTO paystack_accounts(user_id, customer_email, preferred_bank, terms_version)
     VALUES ($1, lower($2), $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET updated_at = paystack_accounts.updated_at
     RETURNING id`,
    [user.id, user.email, preferredBank(), user.terms_version]);
  return row.id;
}

// Fire-and-forget after a commit: the request happens now if Paystack is reachable, otherwise the
// job retries it. Never throws into the caller (signup must not fail because Paystack is down).
function kick(accountId) {
  if (!accountId) return;
  setImmediate(() => {
    processAccount(accountId).catch((error) => {
      console.error('[paystack] account request failed', error.code || error.message);
      require('../monitoring').reportBackground(error, 'paystackAccounts', 'request_account');
    });
  });
}

function retryAt(attempts) {
  return new Date(Date.now() + RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1]);
}

// Claims one account (queued, due for retry, or an interrupted claim) and asks Paystack for it.
async function processAccount(accountId) {
  const { rows: [claimed] } = await db.query(
    `UPDATE paystack_accounts SET status='requesting', attempts=attempts+1, updated_at=now()
      WHERE id=$1 AND attempts < $2 AND (
            status='queued'
         OR (status='failed' AND next_attempt_at <= now())
         OR (status='requesting' AND updated_at < now() - make_interval(secs => $3)))
      RETURNING *`,
    [accountId, MAX_ATTEMPTS, STALE_CLAIM_MS / 1000]);
  if (!claimed) return null;

  // A retry may follow a request Paystack actually accepted: look first, so no second account is made.
  if (claimed.attempts > 1) {
    const existing = await lookupAccount(claimed).catch(() => null);
    if (existing) return existing;
  }

  const { rows: [user] } = await db.query(
    'SELECT id, email, first_name, last_name, full_name, phone, terms_version FROM users WHERE id=$1', [claimed.user_id]);
  if (!user || !user.phone || !termsCurrent(user)) {
    await markFailed(claimed, 'customer_not_ready', { final: true });
    return null;
  }
  try {
    const { firstName, lastName } = splitName(user);
    await paystack.assignDedicatedAccount({
      email: claimed.customer_email, firstName, lastName, phone: user.phone, preferredBank: claimed.preferred_bank,
    });
    await db.query(
      `UPDATE paystack_accounts SET status='requested', requested_at=now(), last_error=NULL, updated_at=now()
        WHERE id=$1 AND status='requesting'`, [claimed.id]);
  } catch (error) {
    if (error.code === 'PAYSTACK_ASSIGN_REJECTED') {
      await markFailed(claimed, String(error.message).slice(0, 200));
    } else {
      // Uncertain: Paystack may have accepted it. Treat it as requested; the job looks the customer up
      // and only asks again (after checking) if no account appears.
      await db.query(
        `UPDATE paystack_accounts SET status='requested', requested_at=now(), last_error=$2, updated_at=now()
          WHERE id=$1 AND status='requesting'`, [claimed.id, String(error.code || error.message).slice(0, 200)]);
    }
  }
  return null;
}

async function markFailed(account, reason, { final = false } = {}) {
  const outOfAttempts = final || account.attempts >= MAX_ATTEMPTS;
  const { rowCount } = await db.query(
    `UPDATE paystack_accounts SET status='failed', last_error=$2, next_attempt_at=$3, updated_at=now()
      WHERE id=$1 AND status IN ('requesting','requested')`,
    [account.id, reason, outOfAttempts ? new Date('9999-12-31T00:00:00Z') : retryAt(account.attempts)]);
  if (rowCount && outOfAttempts) {
    await notifyAdmins(db, 'paystack_account_failed',
      'A customer\'s Paystack wallet account could not be created after several tries. Check it in the database.',
      { paystackAccountId: account.id });
  }
}

// Reads the customer's dedicated account from Paystack and activates ours if it is there.
async function lookupAccount(account) {
  const customer = await paystack.fetchCustomer(account.customer_code || account.customer_email);
  await db.query('UPDATE paystack_accounts SET last_checked_at=now() WHERE id=$1', [account.id]);
  if (!customer) return null;
  const raw = Array.isArray(customer.dedicated_accounts) ? customer.dedicated_accounts[0] : customer.dedicated_account;
  const details = paystack.readDedicatedAccount(raw);
  if (!details) return null;
  return activate(account.id, { customerCode: customer.customer_code, ...details }, 'lookup');
}

async function activate(accountId, { customerCode, accountNumber, accountName, bankName, bankSlug }, source) {
  return db.withTransaction(async (c) => {
    const { rows: [row] } = await c.query(
      `UPDATE paystack_accounts
          SET status='active', customer_code=COALESCE($2, customer_code), account_number=$3, account_name=$4,
              bank_name=$5, bank_slug=COALESCE($6, bank_slug), last_error=NULL,
              activated_at=COALESCE(activated_at, now()), updated_at=now()
        WHERE id=$1 AND (status <> 'active' OR account_number IS DISTINCT FROM $3)
        RETURNING id, user_id, status`,
      [accountId, customerCode || null, accountNumber, accountName, bankName, bankSlug]);
    if (!row) return null;                   // already active with this number
    await audit(c, { userId: row.user_id, action: 'wallet.paystack_account.activated', entityType: 'paystack_account',
      entityId: row.id, details: { source, bankName } });
    await notify(c, row.user_id, 'wallet_account_ready',
      'Your SplitRush wallet account is ready. Open Fund wallet to see the account number.');
    return row;
  });
}

// Finds our account row for a Paystack customer (by customer code, else by the email we sent).
async function findAccountForCustomer(customer) {
  if (!customer || typeof customer !== 'object') return null;
  if (customer.customer_code) {
    const { rows: [row] } = await db.query('SELECT * FROM paystack_accounts WHERE customer_code=$1', [String(customer.customer_code)]);
    if (row) return row;
  }
  if (customer.email) {
    const { rows: [row] } = await db.query('SELECT * FROM paystack_accounts WHERE customer_email=lower($1)', [String(customer.email)]);
    if (row) return row;
  }
  return null;
}

async function handleAssignSuccess(data) {
  const account = await findAccountForCustomer(data.customer);
  if (!account) return;
  const details = paystack.readDedicatedAccount(data.dedicated_account);
  // The webhook is signed by Paystack; if it lacks the details, read them from the customer record.
  if (details) await activate(account.id, { customerCode: data.customer.customer_code, ...details }, 'webhook');
  else await lookupAccount(account);
}

async function handleAssignFailed(data) {
  const account = await findAccountForCustomer(data.customer);
  if (!account || account.status === 'active') return;
  const reason = String((data.identification && data.identification.reason) || data.reason || 'assign_failed').slice(0, 200);
  await markFailed(account, reason);
}

// ---- What the user sees -----------------------------------------------------------------------------

async function userReadiness(userId) {
  const { rows: [user] } = await db.query('SELECT id, phone, terms_version FROM users WHERE id=$1', [userId]);
  if (!user) throw new AppError(404, 'User not found');
  return { needsPhone: !user.phone, needsTerms: !termsCurrent(user) };
}

// While the Fund Wallet modal waits on a requested account, its status checks also ask Paystack
// directly (at most every 10 seconds per account), so the account appears within seconds even when
// the webhook can't reach us (e.g. localhost) or is late. The job does the same for everyone else.
const LIVE_CHECK_AFTER_MS = 5000;
const LIVE_CHECK_EVERY_MS = 10000;
async function refreshIfWaiting(row) {
  if (!row || row.status !== 'requested') return row;
  const { rowCount } = await db.query(
    `UPDATE paystack_accounts SET last_checked_at=now()
      WHERE id=$1 AND status='requested' AND requested_at < now() - make_interval(secs => $2)
        AND (last_checked_at IS NULL OR last_checked_at < now() - make_interval(secs => $3))`,
    [row.id, LIVE_CHECK_AFTER_MS / 1000, LIVE_CHECK_EVERY_MS / 1000]);
  if (!rowCount) return row;
  await lookupAccount(row).catch(() => null);          // uncertain: the next check tries again
  return (await db.query('SELECT * FROM paystack_accounts WHERE id=$1', [row.id])).rows[0];
}

async function accountStatus(userId) {
  if (!enabled()) return { enabled: false };
  const readiness = await userReadiness(userId);
  const { rows: [found] } = await db.query('SELECT * FROM paystack_accounts WHERE user_id=$1', [userId]);
  const row = await refreshIfWaiting(found);
  let status = 'not_started';
  if (row) status = { queued: 'pending', requesting: 'pending', requested: 'pending', active: 'active', failed: 'failed' }[row.status];
  if (!row && (readiness.needsPhone || readiness.needsTerms)) status = 'needs_setup';
  return {
    enabled: true,
    status,
    ...readiness,
    account: row && row.status === 'active'
      ? { accountNumber: row.account_number, accountName: row.account_name, bankName: row.bank_name }
      : null,
  };
}

// The Fund Wallet setup step: saves a missing phone number and the Terms acceptance, then queues the
// account (or re-queues a failed one) and starts the request.
async function setupAccount(userId, { phone, termsAccepted }) {
  if (!enabled()) throw new AppError(409, 'Paystack wallet accounts are not switched on', 'PAYSTACK_DISABLED');
  let accountId;
  try {
    accountId = await db.withTransaction(async (c) => {
      const { rows: [user] } = await c.query('SELECT id, phone, terms_version FROM users WHERE id=$1 FOR UPDATE', [userId]);
      if (!user) throw new AppError(404, 'User not found');
      if (!user.phone) {
        if (typeof phone !== 'string' || !PHONE.test(phone)) {
          throw new AppError(422, 'Enter a valid Nigerian phone number', 'PHONE_REQUIRED');
        }
        await c.query('UPDATE users SET phone=$2, updated_at=now() WHERE id=$1', [userId, phone]);
      }
      if (!termsCurrent(user)) {
        if (termsAccepted !== true) throw new AppError(422, 'Accept the updated Terms to create your wallet account', 'TERMS_REQUIRED');
        await c.query('UPDATE users SET terms_version=$2, terms_accepted_at=now(), updated_at=now() WHERE id=$1',
          [userId, C.TERMS_VERSION]);
        await audit(c, { userId, action: 'user.terms_accepted', entityType: 'user', entityId: userId, details: { version: C.TERMS_VERSION } });
      }
      if (!preferredBank()) throw new AppError(503, 'Wallet accounts are not configured yet', 'PAYSTACK_NOT_CONFIGURED');
      const id = await queueAccount(c, userId);
      // A failed request is tried again now, with a fresh set of attempts.
      await c.query(
        `UPDATE paystack_accounts SET status='queued', attempts=0, next_attempt_at=now(), last_error=NULL, updated_at=now()
          WHERE id=$1 AND status='failed'`, [id]);
      return id;
    });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'users_phone_unique') {
      throw new AppError(409, 'That phone number is already registered', 'PHONE_IN_USE');
    }
    throw error;
  }
  kick(accountId);
  return accountStatus(userId);
}

// How much more the wallet can take (₦50,000 cap, counting deposits still pending elsewhere).
async function fundingRoom(client, userId) {
  const w = wallets();
  const wallet = await w.ensureWallet(client, userId);
  const { rows: [reserved] } = await client.query(
    `SELECT COALESCE(sum(amount),0) AS amount FROM wallet_funding_attempts
      WHERE user_id=$1 AND status IN ('creating','pending') AND expires_at > now()`, [userId]);
  return { wallet, room: Math.max(0, w.MAX_WALLET_BALANCE - w.walletTotal(wallet) - Number(reserved.amount)) };
}

async function roomFor(userId) {
  return db.withTransaction(async (c) => (await fundingRoom(c, userId)).room);
}

// Opening the account details (Add money): returns the account and how much more the wallet can take,
// and marks the account as recently used so missed-webhook checks look at it. Money can be sent any
// time without this; what arrives is what gets credited (within the cap). An optional amount is
// checked against the limits and the cap (kept for API callers that send one).
async function fundingIntent(userId, amountKobo) {
  if (!enabled()) throw new AppError(409, 'Paystack wallet accounts are not switched on', 'PAYSTACK_DISABLED');
  const withAmount = amountKobo !== undefined && amountKobo !== null;
  if (withAmount && (!Number.isSafeInteger(amountKobo) || amountKobo < MIN_DEPOSIT || amountKobo > MAX_DEPOSIT || amountKobo % 100 !== 0)) {
    throw new AppError(422, 'Enter a whole-Naira amount from ₦1,000 to ₦50,000', 'DEPOSIT_AMOUNT_INVALID');
  }
  const room = await roomFor(userId);
  if (withAmount && amountKobo > room) {
    throw new AppError(422, room >= MIN_DEPOSIT
      ? `Your wallet can take up to ₦${(room / 100).toLocaleString('en-NG')} more (₦50,000 limit).`
      : 'Your wallet is at its ₦50,000 limit. Spend some of your balance before adding more.', 'WALLET_LIMIT_EXCEEDED',
    { room });
  }
  const { rows: [row] } = await db.query(
    `UPDATE paystack_accounts SET last_intent_at=now(), updated_at=now()
      WHERE user_id=$1 AND status='active'
      RETURNING account_number, account_name, bank_name`, [userId]);
  if (!row) throw new AppError(409, 'Your wallet account is not ready yet', 'ACCOUNT_NOT_READY', await accountStatus(userId));
  return {
    amount: withAmount ? amountKobo : null,
    room,
    maxBalance: wallets().MAX_WALLET_BALANCE,
    account: { accountNumber: row.account_number, accountName: row.account_name, bankName: row.bank_name },
  };
}

const lagosDate = (date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(date);

// Asks Paystack to re-check the account (respecting its 10-minute limit). Failures are not errors to
// the user: the webhook or the next job run still picks the transfer up.
async function requery(account) {
  if (!account.account_number || !account.bank_slug) return false;
  const { rowCount } = await db.query(
    `UPDATE paystack_accounts SET last_requeried_at=now()
      WHERE id=$1 AND (last_requeried_at IS NULL OR last_requeried_at < now() - make_interval(secs => $2))`,
    [account.id, REQUERY_EVERY_MS / 1000]);
  if (!rowCount) return false;
  try {
    await paystack.requeryDedicatedAccount({ accountNumber: account.account_number, providerSlug: account.bank_slug, date: lagosDate() });
    return true;
  } catch {
    return false;
  }
}

// Missed-webhook fallback: lists the customer's successful Paystack payments since the account was
// made and records any dedicated-account deposit we don't have yet. Each one goes through
// processDeposit, so it is verified with Paystack and recorded once, exactly like a webhook.
// At most once every 15 seconds per account (shares last_checked_at, unused once an account is active).
const SYNC_EVERY_MS = 15000;
async function syncDeposits(account) {
  if (!account || account.status !== 'active' || !account.customer_code) return { checked: false, recorded: 0 };
  const { rowCount } = await db.query(
    `UPDATE paystack_accounts SET last_checked_at=now()
      WHERE id=$1 AND (last_checked_at IS NULL OR last_checked_at < now() - make_interval(secs => $2))`,
    [account.id, SYNC_EVERY_MS / 1000]);
  if (!rowCount) return { checked: false, recorded: 0 };
  const customer = await paystack.fetchCustomer(account.customer_code);
  if (!customer || customer.id == null) return { checked: true, recorded: 0 };
  const madeAt = new Date(account.activated_at || account.created_at).getTime();
  const since = new Date(Math.max(madeAt - C.HOUR, Date.now() - 30 * 24 * C.HOUR));
  const transactions = await paystack.listCustomerTransactions({ customerId: customer.id, from: since.toISOString() });
  const references = [...new Set(transactions
    .filter((tx) => channelOf(tx) === DEDICATED_CHANNEL && tx.reference)
    .map((tx) => String(tx.reference)))];
  if (!references.length) return { checked: true, recorded: 0 };
  const { rows: known } = await db.query('SELECT reference FROM paystack_deposits WHERE reference = ANY($1)', [references]);
  const seen = new Set(known.map((row) => row.reference));
  let recorded = 0;
  for (const reference of references.filter((ref) => !seen.has(ref))) {
    const result = await processDeposit(reference);
    if (result && (result.credited || result.held)) recorded += 1;
  }
  return { checked: true, recorded };
}

// A light check when the user opens the app (Home): records any deposit we haven't heard about,
// without marking the account as recently used. Same 15-second limit per account.
async function checkForDeposits(userId) {
  if (!enabled()) return { recorded: 0 };
  const { rows: [account] } = await db.query(`SELECT * FROM paystack_accounts WHERE user_id=$1 AND status='active'`, [userId]);
  if (!account) return { recorded: 0 };
  try {
    const { recorded } = await syncDeposits(account);
    return { recorded };
  } catch {
    return { recorded: 0 };                  // uncertain: the webhook or the next check still finds it
  }
}

// "I've sent the money", and the open Fund Wallet modal while it waits: look for the transfer now.
async function requestRequery(userId) {
  if (!enabled()) throw new AppError(409, 'Paystack wallet accounts are not switched on', 'PAYSTACK_DISABLED');
  const { rows: [account] } = await db.query(
    `UPDATE paystack_accounts SET last_intent_at=now() WHERE user_id=$1 AND status='active' RETURNING *`, [userId]);
  if (!account) throw new AppError(409, 'Your wallet account is not ready yet', 'ACCOUNT_NOT_READY');
  const requeried = await requery(account);
  let recorded = 0;
  try { ({ recorded } = await syncDeposits(account)); } catch { /* uncertain: the next check or the webhook still finds it */ }
  return { requeried, recorded };
}

// ---- Deposits ---------------------------------------------------------------------------------------

const channelOf = (tx) => (tx && (tx.channel || (tx.authorization && tx.authorization.channel))) || '';

async function processDeposit(reference) {
  if (typeof reference !== 'string' || !reference) return { ignored: 'no_reference' };
  const verified = await paystack.verifyTransaction(reference);   // throws when uncertain -> webhook retried
  if (!verified || verified.status !== 'success' || channelOf(verified) !== DEDICATED_CHANNEL) return { ignored: 'not_a_dedicated_deposit' };
  if (String(verified.reference) !== reference || verified.currency !== 'NGN') return { ignored: 'mismatch' };
  const amount = Number(verified.amount);
  const transactionId = verified.id == null ? '' : String(verified.id);
  if (!Number.isSafeInteger(amount) || amount <= 0 || !transactionId) {
    // Paystack says success but the amount is unusable: retry later rather than guess.
    throw new AppError(502, 'Paystack returned an unusable deposit', 'PAYSTACK_UNCERTAIN');
  }

  const auth = verified.authorization || {};
  const receiver = auth.receiver_bank_account_number ? String(auth.receiver_bank_account_number) : null;
  const customer = verified.customer || {};
  const fees = Number.isSafeInteger(Number(verified.fees)) && Number(verified.fees) >= 0 ? Number(verified.fees) : null;
  const paidAtRaw = verified.paid_at || verified.paidAt || null;
  const paidAt = paidAtRaw && Number.isFinite(new Date(paidAtRaw).getTime()) ? new Date(paidAtRaw) : null;
  const senderName = auth.sender_name ? String(auth.sender_name).slice(0, 200) : null;

  // Which of our accounts received it. The receiving account number decides; Paystack's customer is
  // cross-checked. Anything that doesn't line up is held, never credited automatically:
  //   number known, customer differs      -> held in the number owner's wallet (customer_mismatch)
  //   number unknown, customer known       -> held in that customer's wallet (unmatched_account)
  //   no number in the record, customer known -> credited to that customer (Paystack ties DVA payments to it)
  //   neither known                        -> held with no wallet; an admin can only record a return
  const byNumber = receiver
    ? (await db.query('SELECT * FROM paystack_accounts WHERE account_number=$1', [receiver])).rows[0] : null;
  const byCustomer = await findAccountForCustomer(customer);
  let account = null;
  let reason = null;
  if (byNumber) {
    account = byNumber;
    if (byCustomer && byCustomer.id !== byNumber.id) reason = 'customer_mismatch';
  } else if (byCustomer) {
    account = byCustomer;
    if (receiver) reason = 'unmatched_account';
  } else {
    reason = 'unmatched_account';
  }

  return db.withTransaction(async (c) => {
    let wallet = null;
    if (account) {
      let room;
      ({ wallet, room } = await fundingRoom(c, account.user_id));   // locks the wallet row
      if (!reason && wallet.status !== 'active') reason = 'wallet_frozen';
      else if (!reason && amount > room) reason = 'wallet_limit_exceeded';
    }
    const userId = account ? account.user_id : null;
    const walletId = wallet ? wallet.id : null;
    const status = reason ? 'manual_review' : 'credited';
    const { rows: [deposit] } = await c.query(
      `INSERT INTO paystack_deposits(provider_transaction_id, reference, user_id, wallet_id, paystack_account_id, amount, fees,
                                     receiver_account_number, sender_name, status, failure_reason, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT DO NOTHING RETURNING *`,
      [transactionId, reference, userId, walletId, account ? account.id : null, amount, fees,
        receiver, senderName, status, reason, paidAt]);
    if (!deposit) return { duplicate: true };

    if (status === 'credited') {
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,
                                         provider_reference,description)
         VALUES ($1,$2,'funding',$3,'NGN','successful',$4,'paystack_deposit',$5,$6,'Wallet top-up by bank transfer')`,
        [wallet.id, userId, amount, `PSDEP-${deposit.id}`, deposit.id, reference]);
      await c.query('UPDATE wallets SET available_balance=available_balance+$2,updated_at=now() WHERE id=$1', [wallet.id, amount]);
      await ledger.record(c, { type: 'wallet_funding', refType: 'wallet', refId: wallet.id,
        from: C.ACCOUNTS.PROVIDER_CLEARING, to: C.ACCOUNTS.HELD, amount });
      await audit(c, { userId, action: 'wallet.paystack_deposit.credited', entityType: 'paystack_deposit', entityId: deposit.id,
        details: { amount, fees, reference } });
      await notify(c, userId, 'wallet_funding', 'Your wallet top-up has been confirmed and added to your balance.',
        { amount, paystackDepositId: deposit.id });
      return { credited: amount, depositId: deposit.id };
    }

    // Held for review. The money is booked into held customer funds either way.
    if (wallet) {
      await c.query('UPDATE wallets SET funding_hold_balance=funding_hold_balance+$2,updated_at=now() WHERE id=$1', [wallet.id, amount]);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,
                                         provider_reference,description)
         VALUES ($1,$2,'funding',$3,'NGN','pending',$4,'paystack_deposit',$5,$6,'Top-up held for review')`,
        [wallet.id, userId, amount, `PSDEP-HOLD-${deposit.id}`, deposit.id, reference]);
      await notify(c, userId, 'wallet_funding_review',
        'We received your transfer, but it needs a quick check before you can use it. Contact support if it is not resolved within one business day.',
        { paystackDepositId: deposit.id });
    }
    await ledger.record(c, { type: 'wallet_funding_manual_review', refType: 'paystack_deposit', refId: deposit.id,
      from: C.ACCOUNTS.PROVIDER_CLEARING, to: C.ACCOUNTS.HELD, amount });
    await c.query(
      `INSERT INTO risk_flags(subject_type,subject_id,flag_type,source) VALUES ('paystack_deposit',$1,$2,'paystackFundingService')`,
      [deposit.id, reason]);
    await audit(c, { userId, action: 'wallet.paystack_deposit.held', entityType: 'paystack_deposit', entityId: deposit.id,
      details: { amount, reason, reference } });
    await notifyAdmins(c, 'paystack_deposit_review', 'A wallet top-up is held for review on the Money page.', { paystackDepositId: deposit.id });
    return { held: amount, reason, depositId: deposit.id };
  });
}

// ---- Webhooks ---------------------------------------------------------------------------------------

function eventKey(event) {
  const data = event.data || {};
  const customer = data.customer || {};
  const id = data.id ?? data.reference ?? customer.customer_code ?? customer.email ?? '';
  const account = data.dedicated_account && data.dedicated_account.account_number ? `:${data.dedicated_account.account_number}` : '';
  return `${event.event}:${id}${account}`;
}

// Called only after the signature check. Records the event once; a failed one may be retried.
async function processWebhookEvent(event) {
  if (!event || typeof event.event !== 'string') return { ignored: true };
  const ins = await db.query(
    `INSERT INTO webhook_events(provider, provider_event_id, event_type, payload) VALUES ('paystack',$1,$2,$3)
     ON CONFLICT (provider, provider_event_id) DO UPDATE SET received_at = now(), attempts = webhook_events.attempts + 1
       WHERE webhook_events.processing_status = 'failed' RETURNING id`,
    [eventKey(event).slice(0, 300), event.event, event]);
  if (!ins.rowCount) return { duplicate: true };
  const data = event.data || {};
  try {
    if (event.event === 'charge.success' && channelOf(data) === DEDICATED_CHANNEL) await processDeposit(String(data.reference || ''));
    else if (ASSIGN_SUCCESS.includes(event.event)) await handleAssignSuccess(data);
    else if (ASSIGN_FAILED.includes(event.event)) await handleAssignFailed(data);
    // Anything else (e.g. Pay with Transfer, transfer.* events: withdrawals are paid by hand) is only recorded.
    await db.query(`UPDATE webhook_events SET processing_status='processed', processed_at=now(), last_error=NULL WHERE id=$1`, [ins.rows[0].id]);
  } catch (error) {
    require('../monitoring').captureError(error, { area: 'webhook', provider: 'paystack', event_type: event.event, webhook_event_id: ins.rows[0].id });
    await db.query(`UPDATE webhook_events SET processing_status='failed', last_error=$2 WHERE id=$1`,
      [ins.rows[0].id, String(error.code || error.message).slice(0, 300)]);
    throw error;                                         // non-2xx makes Paystack retry
  }
  return { duplicate: false };
}

// ---- Background job ---------------------------------------------------------------------------------

async function reconcile() {
  if (!paystack.configured()) return;
  // 1. Requests to send (new, due retries, interrupted claims).
  const { rows: due } = await db.query(
    `SELECT id FROM paystack_accounts
      WHERE attempts < $1 AND (status='queued' OR (status='failed' AND next_attempt_at <= now())
            OR (status='requesting' AND updated_at < now() - make_interval(secs => $2)))
      ORDER BY next_attempt_at LIMIT 20`, [MAX_ATTEMPTS, STALE_CLAIM_MS / 1000]);
  for (const { id } of due) await processAccount(id).catch((e) => { console.error('[paystack] request', e.code || e.message); require('../monitoring').reportBackground(e, 'paystackAccounts', 'request_account'); });

  // 2. Requests with no webhook yet: look the customer up; give up on this attempt after 30 minutes.
  const { rows: waiting } = await db.query(
    `SELECT * FROM paystack_accounts
      WHERE status='requested' AND requested_at < now() - interval '1 minute'
        AND (last_checked_at IS NULL OR last_checked_at < now() - make_interval(secs => $1))
      ORDER BY requested_at LIMIT 20`, [CHECK_EVERY_MS / 1000]);
  for (const account of waiting) {
    const found = await lookupAccount(account).catch(() => undefined);
    if (found === undefined) continue;                  // uncertain: try again next run
    if (!found && new Date(account.requested_at).getTime() < Date.now() - REQUEST_TIMEOUT_MS) {
      await markFailed(account, 'no_account_after_request');
    }
  }

  // 3. Missed deposit webhooks, for accounts whose owner recently opened the details to pay: list
  //    their payments every run for 2 hours, then hourly until 24 hours; requery every 10 minutes for
  //    2 hours, then hourly.
  const { rows: recent } = await db.query(
    `SELECT *, last_intent_at > now() - interval '2 hours' AS fresh,
            (last_checked_at IS NULL OR last_checked_at < now() - interval '60 minutes') AS sync_due,
            (last_requeried_at IS NULL OR last_requeried_at < now() - interval '60 minutes') AS requery_due
       FROM paystack_accounts
      WHERE status='active' AND last_intent_at > now() - interval '24 hours'
      ORDER BY last_intent_at DESC LIMIT 50`);
  for (const account of recent) {
    if (account.fresh || account.sync_due) await syncDeposits(account).catch((e) => { console.error('[paystack] sync', e.code || e.message); require('../monitoring').reportBackground(e, 'paystackAccounts', 'sync_deposits'); });
    if (account.fresh || account.requery_due) await requery(account);
  }
}

module.exports = {
  MIN_DEPOSIT,
  MAX_DEPOSIT,
  enabled,
  queueAccount,
  kick,
  processAccount,
  accountStatus,
  setupAccount,
  fundingIntent,
  roomFor,
  requestRequery,
  checkForDeposits,
  syncDeposits,
  processDeposit,
  processWebhookEvent,
  reconcile,
};

// Payout accounts (design/SETTINGS.md Part 5, design/WITHDRAWALS.md v2.0 §5): the bank account a user's
// withdrawals are paid into, by hand. Stored in the existing withdrawal_accounts table. Banks and account
// names come from Paystack (bank list + name lookup only; no transfer recipients).
//   - One ACTIVE account per user (partial unique index). Each save is a new row. EVERY new account can
//     be used 24h after it was added (withdrawals_enabled_at, M6). A replacement for a verified account
//     waits inactive (replaces_account_id) while the current one keeps working; once it is verified and
//     due, activateDue() switches them (on read and by the payoutAccountSwitch job). Rejection leaves the
//     current one. At most one waiting replacement (withdrawal_accounts_one_waiting).
//   - The account number is encrypted at rest (AES-256-GCM via credentialService); only the last 4 digits
//     are readable. Duplicate detection uses a fingerprint: HMAC-SHA256(bank code + number) keyed with
//     PAYOUT_FINGERPRINT_KEY. Raw numbers are never stored or compared for it.
//   - Name matching uses users.legal_name ONLY (never the display name), with the §4D.3 rule.
//   - The 24h security cooldown (users.withdrawals_blocked_until) is separate; withdrawals check both.
//   - status: verified | pending_review | rejected. Responses never contain the full number.
const crypto = require('crypto');
const db = require('../config/database');
const paystack = require('../config/paystack');
const C = require('../config/constants');
const credentials = require('./credentialService');
const reauth = require('./reauthService');
const { notify, notifyAdmins } = require('./notificationService');
const { audit } = require('../utils/audit');
const { AppError } = require('../utils/errors');
const { lagosDateTime } = require('../utils/dates');

// ---- Names (§4D.2, §4D.3) ------------------------------------------------------------------------------
// Uppercase; accents and apostrophes removed (O'Kafor = OKAFOR); any other non-letter becomes a space.
const tokens = (name) => String(name || '')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/['’`]/g, '')
  .toUpperCase().replace(/[^A-Z]+/g, ' ')
  .trim().split(/\s+/).filter(Boolean);
const TITLES = new Set(['MR', 'MRS', 'MISS', 'MS', 'DR', 'CHIEF', 'ALHAJI', 'ALHAJA', 'ENGR', 'PASTOR', 'PROF']);
// Words that count for matching: no titles, no single letters (initials).
const nameWords = (name) => [...new Set(tokens(name).filter((w) => w.length > 1 && !TITLES.has(w)))];

// Match = at least two words shared, in any order. A legal name with fewer than two usable words never
// matches (always review). No fuzzy matching.
function nameMatches(legalName, bankAccountName) {
  const legal = nameWords(legalName);
  if (legal.length < 2) return false;
  const bank = new Set(nameWords(bankAccountName));
  return legal.filter((w) => bank.has(w)).length >= 2;
}

// Legal name entry (§4D.2): 2–100 characters, letters, spaces, hyphens, apostrophes, full stops, and at
// least two words. Returns the cleaned value or throws.
function cleanLegalName(value) {
  const name = String(value || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 100) throw new AppError(422, 'Your legal name must be 2 to 100 characters.', 'LEGAL_NAME_INVALID');
  if (!/^[\p{L}][\p{L} .'’-]*$/u.test(name)) throw new AppError(422, 'Use letters, spaces, hyphens, apostrophes and full stops only.', 'LEGAL_NAME_INVALID');
  if (name.split(' ').filter((w) => /\p{L}/u.test(w)).length < 2) {
    throw new AppError(422, 'Enter your full name: at least your first and last name.', 'LEGAL_NAME_INVALID');
  }
  return name;
}

const BUSINESS_WORDS = new Set(['LTD', 'LIMITED', 'VENTURES', 'ENTERPRISES', 'ENTERPRISE', 'NIG', 'SERVICES', 'GLOBAL', 'CONCEPT', 'STORES']);
// SplitRush has no business accounts, so every business-looking bank name is a review flag.
const looksLikeBusiness = (bankAccountName) => tokens(bankAccountName).some((w) => BUSINESS_WORDS.has(w));

// ---- Account number at rest and fingerprint ----------------------------------------------------------
function encryptAccountNumber(accountNumber) {
  const value = String(accountNumber);
  if (!/^\d{10}$/.test(value)) throw new Error('Account numbers are 10 digits');
  const e = credentials.encrypt(value);
  return { enc: e.ciphertext, nonce: e.nonce, tag: e.authTag, keyVersion: e.keyVersion, last4: value.slice(-4) };
}

// The full number for sending a withdrawal: decrypted, or the legacy plain column for rows the
// one-off script hasn't encrypted yet. Throws if the key is missing or the data was tampered with.
function accountNumberFor(row) {
  if (row.account_number_enc) {
    const value = credentials.decrypt({
      ciphertext: row.account_number_enc, nonce: row.account_number_nonce,
      auth_tag: row.account_number_tag, key_version: row.account_number_key_version,
    });
    if (!/^\d{10}$/.test(String(value))) throw new Error('Stored account number is invalid');
    return String(value);
  }
  if (row.account_number) return String(row.account_number);
  throw new Error('Payout account has no account number');
}

// HMAC-SHA256(bank code + account number). PAYOUT_FINGERPRINT_KEY must NEVER change once set: every
// stored fingerprint would stop matching and duplicate accounts would no longer be detected.
function fingerprintKey() {
  const key = process.env.PAYOUT_FINGERPRINT_KEY;
  if (!key || key.length < 32) throw new AppError(503, 'Payout accounts are unavailable right now. Please try again later.', 'FINGERPRINT_KEY_MISSING');
  return key;
}
function fingerprint(bankCode, accountNumber) {
  return crypto.createHmac('sha256', fingerprintKey()).update(`${bankCode}:${accountNumber}`).digest('hex');
}

// ---- One-off upgrade of existing accounts (scripts/secure-payout-accounts.js) ----------------------
// For each user with saved accounts: the newest verified one becomes active and is name-checked against
// the legal name (match = verified, otherwise pending_review and the user is told); every plain account
// number is encrypted and the plain column emptied; missing fingerprints are added. Safe to run again.
// Never logs or returns account numbers.
async function secureExistingAccounts() {
  const { rows: owners } = await db.query('SELECT DISTINCT user_id FROM withdrawal_accounts');
  const summary = { users: owners.length, activated: 0, verified: 0, pendingReview: 0, encrypted: 0 };
  for (const { user_id: userId } of owners) {
    await db.withTransaction(async (c) => {
      const { rows: accounts } = await c.query(
        `SELECT * FROM withdrawal_accounts WHERE user_id=$1 ORDER BY GREATEST(created_at, updated_at) DESC FOR UPDATE`, [userId]);
      if (!accounts.some((a) => a.is_active)) {
        const newest = accounts.find((a) => a.verified);
        if (newest) {
          const { rows: [user] } = await c.query('SELECT legal_name FROM users WHERE id=$1', [userId]);
          const matched = nameMatches(user.legal_name, newest.account_name);
          await c.query(
            `UPDATE withdrawal_accounts SET is_active=true, status=$2, name_matched=$3,
                    review_flags = CASE WHEN $3 THEN '{}'::text[] ELSE ARRAY['name_mismatch'] END, updated_at=updated_at WHERE id=$1`,
            [newest.id, matched ? 'verified' : 'pending_review', matched]);
          await audit(c, { userId, action: 'payout_account.migrated', entityType: 'withdrawal_account', entityId: newest.id,
            details: { bank_name: newest.bank_name, last4: newest.account_last4, status: matched ? 'verified' : 'pending_review' } });
          if (!matched) {
            await notify(c, userId, 'security_alert',
              'Your payout account needs a quick check by our team before you can withdraw to it. You can see its status in Settings.');
          }
          summary.activated += 1;
          summary[matched ? 'verified' : 'pendingReview'] += 1;
        }
      }
      for (const a of accounts) {
        if (a.account_number_enc || !a.account_number) continue;
        const e = encryptAccountNumber(a.account_number);
        await c.query(
          `UPDATE withdrawal_accounts SET account_number_enc=$2, account_number_nonce=$3, account_number_tag=$4,
                  account_number_key_version=$5, account_last4=$6, account_number=NULL WHERE id=$1`,
          [a.id, e.enc, e.nonce, e.tag, e.keyVersion, e.last4]);
        summary.encrypted += 1;
      }
    });
  }
  summary.fingerprinted = await backfillFingerprints();
  return summary;
}

// Adds fingerprints to accounts saved before Part 4D. Decrypts each number in memory only, stores the
// HMAC, never logs or returns numbers. Safe to run more than once (only rows without one are touched).
async function backfillFingerprints() {
  fingerprintKey();
  const { rows } = await db.query('SELECT id FROM withdrawal_accounts WHERE account_fingerprint IS NULL');
  let done = 0;
  for (const { id } of rows) {
    await db.withTransaction(async (c) => {
      const { rows: [row] } = await c.query('SELECT * FROM withdrawal_accounts WHERE id=$1 AND account_fingerprint IS NULL FOR UPDATE', [id]);
      if (!row) return;
      await c.query('UPDATE withdrawal_accounts SET account_fingerprint=$2 WHERE id=$1', [id, fingerprint(row.bank_code, accountNumberFor(row))]);
      done += 1;
    });
  }
  return done;
}

// Re-encrypts account numbers stored under an older key version (key rotation).
async function rotateAll() {
  const current = credentials.currentVersion();
  const { rows } = await db.query(
    `SELECT id FROM withdrawal_accounts WHERE account_number_enc IS NOT NULL AND account_number_key_version <> $1`, [current]);
  for (const { id } of rows) {
    await db.withTransaction(async (c) => {
      const { rows: [row] } = await c.query('SELECT * FROM withdrawal_accounts WHERE id=$1 FOR UPDATE', [id]);
      const e = encryptAccountNumber(accountNumberFor(row));
      await c.query(
        `UPDATE withdrawal_accounts SET account_number_enc=$2, account_number_nonce=$3, account_number_tag=$4, account_number_key_version=$5 WHERE id=$1`,
        [id, e.enc, e.nonce, e.tag, e.keyVersion]);
    });
  }
  const { rows: [left] } = await db.query(
    `SELECT count(*)::int n FROM withdrawal_accounts WHERE account_number_enc IS NOT NULL AND account_number_key_version <> $1`, [current]);
  return { reencrypted: rows.length, remaining: left.n };
}

// ---- Settings: the user's payout account ------------------------------------------------------------
const RESOLVE_FAILED = "We couldn't verify this bank account. Check the bank and account number and try again.";
const NEUTRAL_REVIEW = 'This account needs a quick review before you can withdraw to it.';
// §4D.4 message, without a review time (owner decision W15).
const mismatchMessage = (bankName, legalName) => `The name on this bank account (${bankName}) doesn't match the name on your SplitRush account (${legalName}). `
  + 'Our team will review it before you can withdraw to it. You can also add a different account in your own name.';
const masked = (last4) => `******${last4}`;
const REJECT_REASONS = [
  "Account name doesn't match your SplitRush account",
  'Account belongs to someone else',
  'Business account not accepted',
  'Unable to verify this account',
];

// What the browser may see: never the full number, never the flags.
function view(row) {
  if (!row) return null;
  return {
    id: row.id,
    bankName: row.bank_name,
    maskedNumber: masked(row.account_last4),
    accountName: row.account_name,
    status: row.status,
    availableFrom: row.withdrawals_enabled_at,
    availableFromText: lagosDateTime(row.withdrawals_enabled_at),
    onHold: new Date(row.withdrawals_enabled_at) > new Date(),
    createdAt: row.created_at,
  };
}
const COLS = 'id, bank_name, account_last4, account_name, status, withdrawals_enabled_at, created_at';

async function activeAccount(userId, q = db) {
  const { rows: [row] } = await q.query(`SELECT ${COLS} FROM withdrawal_accounts WHERE user_id=$1 AND is_active`, [userId]);
  return view(row);
}
// A replacement waiting to take over (verified and waiting for its 24h, or under review). The active
// account stays in use meanwhile.
const WAITING = `NOT is_active AND deactivated_at IS NULL AND replaces_account_id IS NOT NULL AND status IN ('verified','pending_review')`;
async function pendingChange(userId, q = db) {
  const { rows: [row] } = await q.query(`SELECT ${COLS} FROM withdrawal_accounts WHERE user_id=$1 AND ${WAITING}`, [userId]);
  return view(row);
}
// The most recent account an admin turned down, if there is nothing newer (shown once in Settings).
async function lastRejected(userId, q = db) {
  const { rows: [row] } = await q.query(
    `SELECT ${COLS}, review_reason FROM withdrawal_accounts a WHERE user_id=$1 AND status='rejected' AND reviewed_by IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM withdrawal_accounts b WHERE b.user_id=a.user_id AND b.created_at > a.created_at)
      ORDER BY reviewed_at DESC LIMIT 1`, [userId]);
  return row ? { ...view(row), reason: row.review_reason } : null;
}

// Switch-over (§5): a verified replacement whose 24h have passed becomes the active account; the old one
// is kept as history. For one user (on read) or everyone due (job). Returns how many switched.
async function activateDue(userId = null) {
  const { rows: due } = await db.query(
    `SELECT id, user_id FROM withdrawal_accounts WHERE ${WAITING} AND status='verified' AND withdrawals_enabled_at <= now()
        ${userId ? 'AND user_id=$1' : ''} ORDER BY withdrawals_enabled_at LIMIT 200`, userId ? [userId] : []);
  let switched = 0;
  for (const d of due) {
    const done = await db.withTransaction(async (c) => {
      const { rows: [n] } = await c.query(
        `SELECT * FROM withdrawal_accounts WHERE id=$1 AND ${WAITING} AND status='verified' AND withdrawals_enabled_at <= now() FOR UPDATE`, [d.id]);
      if (!n) return false;
      await c.query('UPDATE withdrawal_accounts SET is_active=false, deactivated_at=now(), updated_at=now() WHERE user_id=$1 AND is_active', [n.user_id]);
      await c.query('UPDATE withdrawal_accounts SET is_active=true, updated_at=now() WHERE id=$1', [n.id]);
      await audit(c, { userId: n.user_id, action: 'payout_account.switched', entityType: 'withdrawal_account', entityId: n.id,
        details: { bank_name: n.bank_name, last4: n.account_last4, replaces: n.replaces_account_id } });
      await notify(c, n.user_id, 'security_alert',
        `Your new bank account (${n.bank_name} ${masked(n.account_last4)}) is now the account your withdrawals are paid into. If this wasn't you, contact support now.`,
        { payoutAccountId: n.id });
      return true;
    });
    if (done) switched += 1;
  }
  return switched;
}

// Paystack bank list (GET /bank?currency=NGN), cached on the server for 6 hours. Only active,
// non-deleted banks; the browser gets { code, name } only.
let bankCache = { at: 0, banks: [] };
async function listBanks() {
  if (Date.now() - bankCache.at < 6 * C.HOUR && bankCache.banks.length) return bankCache.banks;
  const raw = await paystack.listBanks();
  const seen = new Set();
  const banks = raw
    .filter((b) => b && b.code && b.name && b.active !== false && !b.is_deleted)
    .map((b) => ({ code: String(b.code), name: String(b.name) }))
    .filter((b) => (seen.has(b.code) ? false : seen.add(b.code)))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!banks.length) throw new AppError(502, 'Could not load the bank list', 'BANK_LIST_FAILED');
  bankCache = { at: Date.now(), banks };
  return banks;
}

// The bank must be one from the (server-side, cached) Paystack list; its name comes from there.
async function bankFor(bankCode) {
  const banks = await listBanks();
  const bank = banks.find((b) => b.code === String(bankCode));
  if (!bank) throw new AppError(422, 'Choose your bank from the list.', 'BANK_UNKNOWN');
  return bank;
}

// The account name as the bank returns it. Any failure, or a bank that returns no name, blocks the
// save (decision S3). Provider messages never reach the browser.
async function resolveName(bankCode, accountNumber) {
  let name = null;
  try {
    const resolved = await paystack.resolveAccount({ accountNumber, bankCode });
    name = resolved && resolved.account_name;
  } catch (error) {
    // Paystack busy, rate-limited (429) or down: not the member's details, so don't say they're wrong.
    if (error.code === 'PAYSTACK_UNCERTAIN') throw new AppError(503, "We couldn't check this account with your bank right now. Please try again in a few minutes.", 'BANK_CHECK_UNAVAILABLE');
    name = null;
  }
  name = String(name || '').trim().replace(/\s+/g, ' ');
  if (!name) throw new AppError(422, RESOLVE_FAILED, 'BANK_RESOLUTION_FAILED');
  return name;
}

async function legalNameOf(q, userId, lock = false) {
  const { rows: [user] } = await q.query(
    `SELECT id, legal_name, withdrawals_blocked_until, withdrawals_blocked_until > now() AS cooling FROM users WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [userId]);
  if (!user.legal_name) throw new AppError(409, 'Enter your full name as it appears on your bank account first.', 'LEGAL_NAME_REQUIRED');
  return user;
}

// Step 2 of the dialog: shows the bank's account name. Nothing is saved; the save re-checks everything.
async function preview(userId, { bankCode, accountNumber }) {
  const user = await legalNameOf(db, userId);
  const bank = await bankFor(bankCode);
  const accountName = await resolveName(bank.code, accountNumber);
  const nameMatched = nameMatches(user.legal_name, accountName);
  return {
    bankName: bank.name,
    maskedNumber: masked(accountNumber.slice(-4)),
    accountName,
    nameMatched,
    message: nameMatched ? null : mismatchMessage(accountName, user.legal_name),
  };
}

// Same account (same bank + number) as one of these rows? Compared in memory only.
function sameAccount(row, bankCode, accountNumber, fp) {
  if (!row || row.bank_code !== bankCode) return false;
  if (row.account_fingerprint) return row.account_fingerprint === fp;
  try { return accountNumberFor(row) === accountNumber; } catch { return false; }
}

// After "Confirm it's you" (a payout_account grant, emailed code). The name is re-resolved here (never
// taken from the browser); flags decide verified vs pending_review (§4D.4). Every new account waits 24h;
// a replacement for a verified account waits while that account keeps working.
async function save(userId, { bankCode, accountNumber }, grantToken) {
  await legalNameOf(db, userId);
  const bank = await bankFor(bankCode);
  const accountName = await resolveName(bank.code, accountNumber);
  const fp = fingerprint(bank.code, accountNumber);
  const enc = encryptAccountNumber(accountNumber);
  // No Paystack transfer recipient: withdrawals are paid by hand (design/WITHDRAWALS.md v2.0).
  return db.withTransaction(async (c) => {
    const user = await legalNameOf(c, userId, true);
    await reauth.consume(c, userId, 'payout_account', grantToken);
    const { rows: mine } = await c.query(`SELECT * FROM withdrawal_accounts WHERE user_id=$1 AND (is_active OR (${WAITING})) FOR UPDATE`, [userId]);
    const current = mine.find((a) => a.is_active) || null;
    const waiting = mine.find((a) => !a.is_active) || null;
    if (sameAccount(current, bank.code, accountNumber, fp) || sameAccount(waiting, bank.code, accountNumber, fp)) {
      throw new AppError(409, 'This account is already saved.', 'SAME_PAYOUT_ACCOUNT');
    }
    const { rows: [everVerified] } = await c.query(
      `SELECT 1 FROM withdrawal_accounts WHERE user_id=$1 AND status='verified' LIMIT 1`, [userId]);
    const isChange = Boolean(everVerified);

    // §4D.4 flags.
    const flags = [];
    const matched = nameMatches(user.legal_name, accountName);
    if (!matched) flags.push('name_mismatch');
    const { rows: [shared] } = await c.query(
      `SELECT 1 FROM withdrawal_accounts WHERE account_fingerprint=$1 AND user_id<>$2 AND (is_active OR (${WAITING})) LIMIT 1`, [fp, userId]);
    if (shared) flags.push('shared_account');
    if (user.cooling) flags.push('security_cooldown');
    if (looksLikeBusiness(accountName)) flags.push('business_name');
    const status = flags.length ? 'pending_review' : 'verified';
    // A verified current account keeps working; the new one waits to replace it.
    const waits = Boolean(current && current.status === 'verified');

    // A newer save replaces an older replacement still waiting, or a current account never approved.
    const superseded = [waiting, current && !waits ? current : null].filter(Boolean);
    for (const old of superseded) {
      await c.query(
        `UPDATE withdrawal_accounts SET is_active=false, deactivated_at=now(), updated_at=now(),
                status = CASE WHEN status='pending_review' THEN 'rejected' ELSE status END,
                review_reason = 'Replaced by a newer account'
          WHERE id=$1`, [old.id]);
    }
    const holdSecs = C.NEW_ACCOUNT_WAIT_MS / 1000;   // M6: every new account; counts from when it is added
    const { rows: [row] } = await c.query(
      `INSERT INTO withdrawal_accounts(user_id, bank_name, bank_code, account_number, account_name, verified,
              account_last4, account_number_enc, account_number_nonce, account_number_tag, account_number_key_version,
              status, name_matched, is_active, withdrawals_enabled_at, account_fingerprint, review_flags, replaces_account_id,
              bank_provider)
       VALUES ($1,$2,$3,NULL,$4,true,$5,$6,$7,$8,$9,$10,$11,$12, now() + make_interval(secs => $13),$14,$15,$16,'paystack')
       RETURNING *`,
      [userId, bank.name, bank.code, accountName, enc.last4, enc.enc, enc.nonce, enc.tag, enc.keyVersion,
        status, matched, !waits, holdSecs, fp, flags, waits ? current.id : null]);
    const saved = view(row);
    await audit(c, {
      userId, action: isChange ? 'payout_account.changed' : 'payout_account.added', entityType: 'withdrawal_account', entityId: row.id,
      details: { bank_name: bank.name, last4: enc.last4, status, flags, replaces: current ? current.id : null },
    });
    await notify(c, userId, 'security_alert',
      `A new bank account (${bank.name} ${saved.maskedNumber}) was added to your SplitRush account. `
      + (status === 'verified' ? `It can be used from ${saved.availableFromText}.` : 'Our team will check it before it can be used.')
      + " If this wasn't you, contact support now.",
      { payoutAccountId: row.id });
    if (status === 'pending_review') {
      await notifyAdmins(c, 'payout_account_review', 'A payout account is waiting for review.', { payoutAccountId: row.id });
    }
    let message;
    if (status === 'verified') message = `You'll be able to use this account from ${saved.availableFromText}.`;
    else if (flags.includes('name_mismatch')) message = "The name on this account doesn't match your SplitRush account. We'll review it and email you.";
    else message = NEUTRAL_REVIEW;
    if (waits) message += ' Your current account stays in use until then.';
    return { result: status === 'verified' ? 'added' : 'review', account: waits ? view(current) : saved, pendingChange: waits ? saved : null, message };
  });
}

// ---- Admin review (§4D.5) ------------------------------------------------------------------------------
const maskEmail = (email) => { const [l, d] = String(email).split('@'); return `${l.slice(0, 1)}***@${d}`; };

async function pendingReview() {
  const { rows } = await db.query(
    `SELECT a.id, a.user_id, a.bank_name, a.account_last4, a.account_name, a.created_at, a.review_flags, a.review_note,
            a.reviewed_at, a.replaces_account_id, u.full_name, u.legal_name, u.email,
            EXISTS (SELECT 1 FROM withdrawal_accounts p WHERE p.user_id=a.user_id AND p.id<>a.id AND p.status='verified') AS is_change,
            (u.credentials_changed_at > now() - interval '7 days'
              OR EXISTS (SELECT 1 FROM audit_logs l WHERE l.user_id=a.user_id AND l.action='settings.legal_name.changed'
                           AND l.created_at > now() - interval '7 days')) AS recent_security_change
       FROM withdrawal_accounts a JOIN users u ON u.id = a.user_id
      WHERE a.status = 'pending_review' AND a.deactivated_at IS NULL AND (a.is_active OR a.replaces_account_id IS NOT NULL)
      ORDER BY a.created_at`);
  return rows.map((r) => ({ ...r, email: maskEmail(r.email), masked_number: masked(r.account_last4) }));
}

// decision: approve | reject (reason from REJECT_REASONS) | request_info. Every decision is recorded on
// the row and in the audit log, and the user is told (bell + email).
async function review(adminId, accountId, decision, { reason, note } = {}) {
  return db.withTransaction(async (c) => {
    const { rows: [a] } = await c.query('SELECT * FROM withdrawal_accounts WHERE id=$1 FOR UPDATE', [accountId]);
    if (!a) throw new AppError(404, 'Payout account not found');
    if (a.status !== 'pending_review' || a.deactivated_at || (!a.is_active && !a.replaces_account_id)) throw new AppError(409, 'This payout account is not waiting for review', 'NOT_PENDING');
    const label = `${a.bank_name} ${masked(a.account_last4)}`;
    let message;
    if (decision === 'approve') {
      // A replacement stays waiting until its 24h (from when it was added) have passed; activateDue()
      // then switches it in. A first account is already the active one.
      await c.query(
        `UPDATE withdrawal_accounts SET status='verified', reviewed_by=$2, reviewed_at=now(), review_note=$3, review_reason=NULL, updated_at=now()
          WHERE id=$1`, [a.id, adminId, note || null]);
      const opens = new Date(a.withdrawals_enabled_at) > new Date() ? ` You can use it from ${lagosDateTime(a.withdrawals_enabled_at)}.` : ' You can use it now.';
      message = `Your payout account has been approved (${label}).${opens}`;
    } else if (decision === 'reject') {
      if (!REJECT_REASONS.includes(reason)) throw new AppError(422, 'Choose a reason from the list', 'REASON_REQUIRED');
      await c.query(
        `UPDATE withdrawal_accounts SET status='rejected', is_active=false, deactivated_at=COALESCE(deactivated_at, now()),
                reviewed_by=$2, reviewed_at=now(), review_reason=$3, review_note=$4, updated_at=now() WHERE id=$1`,
        [a.id, adminId, reason, note || null]);
      message = `Your payout account ${label} was not approved: ${reason}. Please add a bank account in your own name.`
        + (a.replaces_account_id ? ' Your current payout account is still in use.' : '');
    } else if (decision === 'request_info') {
      await c.query('UPDATE withdrawal_accounts SET reviewed_by=$2, reviewed_at=now(), review_note=$3, updated_at=now() WHERE id=$1', [a.id, adminId, note || null]);
      message = `We need a little more information to check your payout account ${label}. Please contact support with a screenshot of your bank app showing the account name.`;
    } else {
      throw new AppError(422, 'Unknown decision');
    }
    await audit(c, {
      userId: adminId, action: `payout_account.review_${decision}`, entityType: 'withdrawal_account', entityId: a.id,
      details: { owner: a.user_id, bank_name: a.bank_name, last4: a.account_last4, reason: reason || null, note: note || null, flags: a.review_flags },
    });
    await notify(c, a.user_id, 'payout_account_reviewed', message, { payoutAccountId: a.id });
    return { id: a.id, decision, userId: a.user_id };
  }).then(async (r) => { if (decision === 'approve') await activateDue(r.userId); return { id: r.id, decision: r.decision }; });
}

module.exports = {
  listBanks, tokens, nameWords, nameMatches, cleanLegalName, looksLikeBusiness, encryptAccountNumber, accountNumberFor, fingerprint,
  secureExistingAccounts, backfillFingerprints, rotateAll,
  activeAccount, pendingChange, lastRejected, activateDue, preview, save, pendingReview, review, REJECT_REASONS, RESOLVE_FAILED, NEUTRAL_REVIEW, mismatchMessage,
};

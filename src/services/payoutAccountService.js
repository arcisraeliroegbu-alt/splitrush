// Payout accounts (design/SETTINGS.md Part 5): the bank account a user withdraws to. Stored in the
// existing withdrawal_accounts table (Flutterwave bank codes; withdrawals are sent by Flutterwave).
//   - One active account per user (partial unique index); each change is a new row, the old one is
//     deactivated and kept for history and for withdrawals already approved to it.
//   - The account number is encrypted at rest (AES-256-GCM via credentialService, same key and
//     rotation as login details); only the last 4 digits are kept readable. Responses never contain
//     the full number.
//   - status: verified (name matched, or approved by an admin) | pending_review | rejected.
//   - withdrawals_enabled_at: the 72h hold after an add/change (S2), enforced by walletService.withdraw.
const db = require('../config/database');
const flw = require('../config/flutterwave');
const C = require('../config/constants');
const credentials = require('./credentialService');
const { notify, notifyAdmins } = require('./notificationService');
const { audit } = require('../utils/audit');
const { AppError } = require('../utils/errors');
const { confirmPassword } = require('../utils/confirmPassword');
const { lagosDateTime } = require('../utils/dates');

// ---- Name match (S1) --------------------------------------------------------------------------------
// Uppercase, accents and apostrophes removed (O'Kafor = OKAFOR), anything else that isn't a letter
// becomes a space.
const tokens = (name) => String(name || '')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/['’`]/g, '')
  .toUpperCase().replace(/[^A-Z]+/g, ' ')
  .trim().split(/\s+/).filter(Boolean);

// The user's registered name: first + last name (fixed at signup), else the full name.
function registeredNameTokens(user) {
  const fromParts = [...tokens(user.first_name), ...tokens(user.last_name)];
  return [...new Set(fromParts.length ? fromParts : tokens(user.full_name))];
}

// Auto-verify only when at least two distinct words of the registered name appear in the bank's name
// (any order; case and punctuation ignored). Never a partial or fuzzy match.
function nameMatches(user, bankAccountName) {
  const bank = new Set(tokens(bankAccountName));
  const hits = registeredNameTokens(user).filter((t) => bank.has(t));
  return new Set(hits).size >= 2;
}

// ---- Account number at rest ------------------------------------------------------------------------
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

// ---- One-off upgrade of existing accounts (scripts/secure-payout-accounts.js) ----------------------
// For each user with saved accounts: the newest verified one becomes active and is name-checked
// (match = verified, otherwise pending_review and the user is told); every plain account number is
// encrypted and the plain column emptied. Safe to run again: users who already have an active account
// are not re-chosen, and already-encrypted rows are skipped.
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
          const { rows: [user] } = await c.query('SELECT first_name, last_name, full_name FROM users WHERE id=$1', [userId]);
          const matched = nameMatches(user, newest.account_name);
          await c.query(
            `UPDATE withdrawal_accounts SET is_active=true, status=$2, name_matched=$3, updated_at=updated_at WHERE id=$1`,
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
  return summary;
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
const MISMATCH = "The account name doesn't match the name on your SplitRush account. Our team will review it before withdrawals can be made.";
const masked = (last4) => `******${last4}`;

// What the browser may see: never the full number.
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

async function activeAccount(userId, q = db) {
  const { rows: [row] } = await q.query(
    `SELECT id, bank_name, account_last4, account_name, status, withdrawals_enabled_at, created_at
       FROM withdrawal_accounts WHERE user_id=$1 AND is_active`, [userId]);
  return view(row);
}

// The bank must be one from the (server-side, cached) Flutterwave list; its name comes from there.
async function bankFor(bankCode) {
  const banks = await require('./walletService').listBanks();   // lazy: walletService requires this file
  const bank = banks.find((b) => b.code === String(bankCode));
  if (!bank) throw new AppError(422, 'Choose your bank from the list.', 'BANK_UNKNOWN');
  return bank;
}

// The account name as the bank returns it. Any failure, or a bank that returns no name, blocks the
// save (decision S3). Provider messages never reach the browser.
async function resolveName(bankCode, accountNumber) {
  let name = null;
  try {
    const resolved = await flw.resolveBankAccount({ accountNumber, bankCode });
    name = resolved && (resolved.account_name || resolved.accountName);
  } catch { name = null; }
  name = String(name || '').trim().replace(/\s+/g, ' ');
  if (!name) throw new AppError(422, RESOLVE_FAILED, 'BANK_RESOLUTION_FAILED');
  return name;
}

async function namesFor(q, userId, lock = false) {
  const { rows: [user] } = await q.query(
    `SELECT id, email, first_name, last_name, full_name, password_hash IS NOT NULL AS has_password
       FROM users WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [userId]);
  return user;
}

// Step 2 of the modal: shows the bank's account name. Nothing is saved; the save re-checks everything.
async function preview(userId, { bankCode, accountNumber }) {
  const user = await namesFor(db, userId);
  if (!user.has_password) throw new AppError(403, 'Add a password to your account first (use "Email me a link to add a password").', 'NO_PASSWORD');
  const bank = await bankFor(bankCode);
  const accountName = await resolveName(bank.code, accountNumber);
  const nameMatched = nameMatches(user, accountName);
  return {
    bankName: bank.name,
    maskedNumber: masked(accountNumber.slice(-4)),
    accountName,
    nameMatched,
    message: nameMatched ? null : MISMATCH,
  };
}

// Step 3: confirm with the current password. The name is re-resolved here (never taken from the
// browser), the number encrypted, the old account deactivated and the new one activated in one
// transaction, with the 72h hold (S2), a security alert, an audit row (no full number) and, on a
// name mismatch, a review request to admins.
async function save(userId, { bankCode, accountNumber, password }) {
  await confirmPassword(userId, password);
  const bank = await bankFor(bankCode);
  const accountName = await resolveName(bank.code, accountNumber);
  const enc = encryptAccountNumber(accountNumber);
  return db.withTransaction(async (c) => {
    const user = await namesFor(c, userId, true);
    const { rows: [current] } = await c.query('SELECT * FROM withdrawal_accounts WHERE user_id=$1 AND is_active FOR UPDATE', [userId]);
    if (current && current.bank_code === bank.code && current.account_last4 === enc.last4) {
      let same = false;
      try { same = accountNumberFor(current) === accountNumber; } catch { same = false; }
      if (same) throw new AppError(409, 'This is already your payout account.', 'SAME_PAYOUT_ACCOUNT');
    }
    const matched = nameMatches(user, accountName);
    const status = matched ? 'verified' : 'pending_review';
    if (current) {
      await c.query('UPDATE withdrawal_accounts SET is_active=false, deactivated_at=now(), updated_at=now() WHERE id=$1', [current.id]);
    }
    const { rows: [row] } = await c.query(
      `INSERT INTO withdrawal_accounts(user_id, bank_name, bank_code, account_number, account_name, verified,
              account_last4, account_number_enc, account_number_nonce, account_number_tag, account_number_key_version,
              status, name_matched, is_active, withdrawals_enabled_at)
       VALUES ($1,$2,$3,NULL,$4,true,$5,$6,$7,$8,$9,$10,$11,true, now() + make_interval(secs => $12))
       RETURNING *`,
      [userId, bank.name, bank.code, accountName, enc.last4, enc.enc, enc.nonce, enc.tag, enc.keyVersion,
        status, matched, C.PAYOUT_COOLING_OFF_MS / 1000]);
    const saved = view(row);
    await audit(c, {
      userId, action: current ? 'payout_account.changed' : 'payout_account.added', entityType: 'withdrawal_account', entityId: row.id,
      details: { bank_name: bank.name, last4: enc.last4, status, replaced: current ? current.id : null },
    });
    await notify(c, userId, 'security_alert',
      `Your SplitRush payout account was ${current ? 'changed' : 'set'} to ${bank.name} ${saved.maskedNumber}. `
      + `Withdrawals to this account will be available from ${saved.availableFromText}. If this wasn't you, contact support immediately.`,
      { payoutAccountId: row.id });
    if (!matched) {
      await notifyAdmins(c, 'payout_account_review', 'A payout account is waiting for review (name mismatch).', { payoutAccountId: row.id });
    }
    return {
      account: saved,
      message: matched
        ? `Your payout account has been updated. Withdrawals to this account will be available from ${saved.availableFromText}.`
        : `Your payout account has been saved. ${MISMATCH}`,
    };
  });
}

// Admin (/admin/money): payout accounts whose name didn't match, waiting for a decision.
async function pendingReview() {
  const { rows } = await db.query(
    `SELECT a.id, a.user_id, a.bank_name, a.account_last4, a.account_name, a.created_at,
            u.full_name, u.first_name, u.last_name, u.email
       FROM withdrawal_accounts a JOIN users u ON u.id = a.user_id
      WHERE a.is_active AND a.status = 'pending_review'
      ORDER BY a.created_at`);
  return rows.map((r) => ({ ...r, masked_number: masked(r.account_last4) }));
}

// decision: 'verified' (the person is the account holder) or 'rejected'. The 72h hold is unchanged.
async function review(adminId, accountId, decision, note) {
  return db.withTransaction(async (c) => {
    const { rows: [a] } = await c.query('SELECT * FROM withdrawal_accounts WHERE id=$1 FOR UPDATE', [accountId]);
    if (!a) throw new AppError(404, 'Payout account not found');
    if (!a.is_active || a.status !== 'pending_review') throw new AppError(409, 'This payout account is not waiting for review', 'NOT_PENDING');
    await c.query(
      `UPDATE withdrawal_accounts SET status=$2, reviewed_by=$3, reviewed_at=now(), review_note=$4, updated_at=now() WHERE id=$1`,
      [a.id, decision, adminId, note || null]);
    await audit(c, {
      userId: adminId, action: `payout_account.${decision === 'verified' ? 'approved' : 'rejected'}`, entityType: 'withdrawal_account', entityId: a.id,
      details: { bank_name: a.bank_name, last4: a.account_last4, owner: a.user_id },
    });
    const label = `${a.bank_name} ${masked(a.account_last4)}`;
    const onHold = new Date(a.withdrawals_enabled_at) > new Date();
    await notify(c, a.user_id, 'payout_account_reviewed', decision === 'verified'
      ? `Your payout account ${label} was approved.${onHold ? ` Withdrawals to it are available from ${lagosDateTime(a.withdrawals_enabled_at)}.` : ' You can now withdraw to it.'}`
      : `Your payout account ${label} was not approved. Add a different bank account in Settings, or contact support.`,
    { payoutAccountId: a.id });
    return { id: a.id, status: decision };
  });
}

module.exports = {
  tokens, registeredNameTokens, nameMatches, encryptAccountNumber, accountNumberFor, secureExistingAccounts, rotateAll,
  activeAccount, preview, save, pendingReview, review, RESOLVE_FAILED, MISMATCH,
};

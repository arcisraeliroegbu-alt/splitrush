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
const credentials = require('./credentialService');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');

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

module.exports = {
  tokens, registeredNameTokens, nameMatches, encryptAccountNumber, accountNumberFor, secureExistingAccounts, rotateAll,
};

// One-off upgrade of saved payout accounts (design/SETTINGS.md, design/WITHDRAWALS.md Part 4D). Run after
// migrations 016 and 017:
//   node scripts/secure-payout-accounts.js
// For each user with saved bank accounts: the newest becomes their one active payout account and is
// name-checked against their legal name (match = verified, otherwise pending review and the user is
// told); every account number is encrypted (the plain column is emptied); and every account gets its
// fingerprint (HMAC-SHA256 of bank code + account number) for duplicate detection.
// Needs SUBSCRIPTION_CREDENTIALS_KEY and PAYOUT_FINGERPRINT_KEY.
// PAYOUT_FINGERPRINT_KEY must NEVER be changed once set: stored fingerprints would stop matching.
// Safe to run more than once. Prints counts only: never an account number.
require('dotenv').config();
const db = require('../src/config/database');
const payoutAccounts = require('../src/services/payoutAccountService');

(async () => {
  if (!process.env.SUBSCRIPTION_CREDENTIALS_KEY) throw new Error('SUBSCRIPTION_CREDENTIALS_KEY is not set');
  if (!process.env.PAYOUT_FINGERPRINT_KEY) throw new Error('PAYOUT_FINGERPRINT_KEY is not set');
  const s = await payoutAccounts.secureExistingAccounts();
  const { rows: [left] } = await db.query(
    `SELECT count(*) FILTER (WHERE account_number IS NOT NULL)::int plain,
            count(*) FILTER (WHERE account_fingerprint IS NULL)::int unprinted FROM withdrawal_accounts`);
  console.log(`Users: ${s.users}. Active accounts set: ${s.activated} (verified ${s.verified}, pending review ${s.pendingReview}). `
    + `Encrypted: ${s.encrypted}. Fingerprints added: ${s.fingerprinted}. Plain numbers left: ${left.plain}. Without fingerprint: ${left.unprinted}.`);
  await db.pool.end();
  process.exit(left.plain || left.unprinted ? 1 : 0);
})().catch(async (error) => {
  // The message is ours or a database error; it never contains an account number.
  console.error(`Securing payout accounts failed: ${error.message}`);
  await db.pool.end().catch(() => {});
  process.exit(1);
});

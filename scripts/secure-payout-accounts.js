// One-off upgrade after migration 016 (design/SETTINGS.md): for each user with saved bank accounts,
// the newest becomes their one active payout account and is name-checked (match = verified, otherwise
// pending review and the user is told), and every account number is encrypted (the plain column is
// emptied). Needs SUBSCRIPTION_CREDENTIALS_KEY. Safe to run again. Prints counts only, never numbers.
//   node scripts/secure-payout-accounts.js
require('dotenv').config();
const db = require('../src/config/database');
const payoutAccounts = require('../src/services/payoutAccountService');

(async () => {
  if (!process.env.SUBSCRIPTION_CREDENTIALS_KEY) throw new Error('SUBSCRIPTION_CREDENTIALS_KEY is not set');
  const s = await payoutAccounts.secureExistingAccounts();
  const { rows: [left] } = await db.query('SELECT count(*)::int n FROM withdrawal_accounts WHERE account_number IS NOT NULL');
  console.log(`Users: ${s.users}. Active accounts set: ${s.activated} (verified ${s.verified}, pending review ${s.pendingReview}). Encrypted: ${s.encrypted}. Plain numbers left: ${left.n}.`);
  await db.pool.end();
  process.exit(left.n ? 1 : 0);
})().catch(async (error) => {
  console.error(`Securing payout accounts failed: ${error.message}`);
  await db.pool.end().catch(() => {});
  process.exit(1);
});

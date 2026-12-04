// Re-encrypts every stored login detail / invite link with the CURRENT key.
//
// Rotation steps (keys live only in .env, never in the database or in source code):
//   1. Generate a new key:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
//   2. In .env: move the old key into SUBSCRIPTION_CREDENTIALS_OLD_KEYS as "<old version>:<old key>",
//      put the new key in SUBSCRIPTION_CREDENTIALS_KEY and raise SUBSCRIPTION_CREDENTIALS_KEY_VERSION.
//   3. Restart the app (records are also re-encrypted lazily when a member reads them), then run:
//        npm run credentials:rotate
//   4. When it reports 0 remaining, remove the old key from SUBSCRIPTION_CREDENTIALS_OLD_KEYS.
// Prints counts only: never any decrypted value.
require('dotenv').config();
const db = require('../src/config/database');
const credentials = require('../src/services/credentialService');

(async () => {
  const done = await credentials.rotateAll(db);
  const { rows } = await db.query('SELECT key_version FROM subscription_credentials');
  const remaining = rows.filter((r) => credentials.needsReencryption(r)).length;
  // Payout account numbers use the same key (design/SETTINGS.md §5.4).
  const payout = await require('../src/services/payoutAccountService').rotateAll();
  console.log(`Current key version: ${credentials.currentVersion()}. Login details re-encrypted: ${done}, still on an old key: ${remaining}. `
    + `Payout accounts re-encrypted: ${payout.reencrypted}, still on an old key: ${payout.remaining}.`);
  await db.pool.end();
  process.exit(remaining || payout.remaining ? 1 : 0);
})().catch(async (error) => {
  console.error(`Key rotation failed: ${error.message}`);
  await db.pool.end().catch(() => {});
  process.exit(1);
});

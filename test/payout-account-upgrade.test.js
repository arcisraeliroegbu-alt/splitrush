// Migration 016 + scripts/secure-payout-accounts.js (design/SETTINGS.md §5): name matching (S1), the
// one-active-account rule, encryption at rest and the upgrade of existing saved bank accounts.
// Runs against a THROWAWAY PostgreSQL database built from db/schema.sql (dropped afterwards).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
process.env.PAYMENT_PROVIDER = 'flutterwave';
delete process.env.PAYSTACK_SECRET_KEY;
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_payoutup_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let payout;

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${TEST_DB}`); } catch (error) {
    available = false; console.warn(`[payout-account-upgrade] skipped: ${error.message}`); return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL); url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await schema.end();
  process.env.SUBSCRIPTION_CREDENTIALS_KEY = crypto.randomBytes(32).toString('base64');
  process.env.SUBSCRIPTION_CREDENTIALS_KEY_VERSION = '1';
  process.env.PAYOUT_FINGERPRINT_KEY = crypto.randomBytes(32).toString('hex');
  db = require('../src/config/database');
  pool = db.pool;
  payout = require('../src/services/payoutAccountService');
});
test.after(async () => {
  if (pool) await pool.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`); } catch { /* none */ } finally { await admin.end().catch(() => {}); }
});
const it = (name, fn) => test(name, async (t) => { if (!available) return t.skip('PostgreSQL not available'); await fn(); });

async function user(first, last) {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,legal_name,role,email_verified) VALUES ($1,$2,$3,$4,$5,'user',true) RETURNING id`,
    [`${first.toLowerCase()}-${crypto.randomBytes(3).toString('hex')}@example.com`, `${first} ${last}`, first, last, `${first} ${last}`]);
  return u.id;
}
// A legacy saved account (as addWithdrawalAccount wrote it before migration 016).
async function legacyAccount(userId, number, name, ageHours) {
  const { rows: [a] } = await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,created_at,updated_at,account_last4,withdrawals_enabled_at)
     VALUES ($1,'Test Bank','044',$2,$3,true, now() - make_interval(hours => $4), now() - make_interval(hours => $4), right($2,4),
             now() - make_interval(hours => $4) + interval '72 hours') RETURNING id`, [userId, number, name, ageHours]);
  return a.id;
}

test('name match (WITHDRAWALS.md §4D.3): two shared words of the LEGAL name, any order; titles and initials ignored', () => {
  const p = require('../src/services/payoutAccountService');
  assert.equal(p.nameMatches('John Doe', 'DOE JOHN CHUKWUEMEKA'), true);            // spec example
  assert.equal(p.nameMatches('Johnny Doe', 'JOHN DOE'), false);                     // one shared word -> review
  assert.equal(p.nameMatches('Mary Okafor', 'MARY ADEBAYO'), false);
  assert.equal(p.nameMatches("Adaeze O'Kafor", 'okafor, adaeze'), true);            // case and punctuation
  assert.equal(p.nameMatches('Émeka Obi', 'EMEKA OBI'), true);                      // accents
  assert.equal(p.nameMatches('Alhaji Musa Bello', 'MR MUSA BELLO'), true);          // titles ignored
  assert.equal(p.nameMatches('Dr Musa', 'DR MUSA'), false, 'only one usable word: always review');
  assert.equal(p.nameMatches('Chief Musa', 'CHIEF MUSA ALHAJI'), false, 'titles never count as shared words');
  assert.equal(p.nameMatches('J Musa', 'J MUSA'), false, 'single letters are ignored');
  assert.equal(p.nameMatches('', 'ADA OKAFOR'), false);
  assert.equal(p.looksLikeBusiness('OKAFOR VENTURES NIG'), true);
  assert.equal(p.looksLikeBusiness('ADA OKAFOR'), false);
});

it('the upgrade makes the newest account active, name-checks it, encrypts every number and is safe to re-run', async () => {
  const ada = await user('Ada', 'Okafor');
  const older = await legacyAccount(ada, '0123456789', 'ADA OKAFOR', 200);
  const newer = await legacyAccount(ada, '9876543210', 'OKAFOR ADA N', 10);
  const bola = await user('Bola', 'Ade');
  const bolaAcc = await legacyAccount(bola, '1112223334', 'SOMEONE ELSE', 100);

  const first = await payout.secureExistingAccounts();
  assert.deepEqual(first, { users: 2, activated: 2, verified: 1, pendingReview: 1, encrypted: 3, fingerprinted: 3 });
  const rows = (await db.query('SELECT * FROM withdrawal_accounts')).rows;
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId[newer].is_active, true);
  assert.equal(byId[newer].status, 'verified');
  assert.equal(byId[older].is_active, false);
  assert.equal(byId[bolaAcc].status, 'pending_review');
  for (const r of rows) {
    assert.equal(r.account_number, null, 'plain number emptied');
    assert.ok(Buffer.isBuffer(r.account_number_enc));
    assert.ok(!r.account_number_enc.toString('utf8').includes(r.account_last4 === '3210' ? '9876543210' : '0123456789'));
  }
  assert.equal(payout.accountNumberFor(byId[newer]), '9876543210');
  assert.equal(byId[newer].account_last4, '3210');
  // The existing 72h clock is kept: the 10-hour-old account is still on hold, the 100-hour-old one isn't.
  assert.ok(new Date(byId[newer].withdrawals_enabled_at) > new Date());
  assert.ok(new Date(byId[bolaAcc].withdrawals_enabled_at) < new Date());
  const { rows: told } = await db.query(`SELECT 1 FROM notifications WHERE user_id=$1 AND type='security_alert'`, [bola]);
  assert.equal(told.length, 1);

  const again = await payout.secureExistingAccounts();
  assert.deepEqual(again, { users: 2, activated: 0, verified: 0, pendingReview: 0, encrypted: 0, fingerprinted: 0 });
  const fp = (await db.query('SELECT account_fingerprint FROM withdrawal_accounts WHERE id=$1', [newer])).rows[0].account_fingerprint;
  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.equal(fp, payout.fingerprint('044', '9876543210'), 'HMAC of bank code + number');
  assert.notEqual(fp, crypto.createHash('sha256').update('0449876543210').digest('hex'), 'keyed, not a plain hash');
});

it('the database allows only one active payout account per user, and never an account without its number', async () => {
  const u = await user('Chi', 'Eze');
  const a = await legacyAccount(u, '2223334445', 'CHI EZE', 1);
  const b = await legacyAccount(u, '3334445556', 'CHI EZE', 1);
  await db.query('UPDATE withdrawal_accounts SET is_active=true WHERE id=$1', [a]);
  await assert.rejects(db.query('UPDATE withdrawal_accounts SET is_active=true WHERE id=$1', [b]), /withdrawal_accounts_one_active/);
  await assert.rejects(db.query('UPDATE withdrawal_accounts SET account_number=NULL WHERE id=$1', [b]), /withdrawal_accounts_number_stored/);
  await assert.rejects(db.query(`UPDATE withdrawal_accounts SET status='approved' WHERE id=$1`, [b]), /withdrawal_accounts_status_check/);
});

it('key rotation re-encrypts payout account numbers under the new key version', async () => {
  const u = await user('Dayo', 'Ola');
  await legacyAccount(u, '4445556667', 'DAYO OLA', 1);
  await payout.secureExistingAccounts();
  const oldKey = process.env.SUBSCRIPTION_CREDENTIALS_KEY;
  process.env.SUBSCRIPTION_CREDENTIALS_OLD_KEYS = `1:${oldKey}`;
  process.env.SUBSCRIPTION_CREDENTIALS_KEY = crypto.randomBytes(32).toString('base64');
  process.env.SUBSCRIPTION_CREDENTIALS_KEY_VERSION = '2';
  try {
    const r = await payout.rotateAll();
    assert.equal(r.remaining, 0);
    assert.ok(r.reencrypted >= 1);
    const { rows: [row] } = await db.query(`SELECT * FROM withdrawal_accounts WHERE user_id=$1`, [u]);
    assert.equal(row.account_number_key_version, 2);
    assert.equal(payout.accountNumberFor(row), '4445556667');
  } finally {
    process.env.SUBSCRIPTION_CREDENTIALS_KEY = oldKey;
    process.env.SUBSCRIPTION_CREDENTIALS_KEY_VERSION = '1';
    delete process.env.SUBSCRIPTION_CREDENTIALS_OLD_KEYS;
  }
});

// Withdrawals through Paystack Transfers (design/WITHDRAWALS.md Parts 4A, 5, 9, 12, 14): fees, the
// Withdraw window's status and quote, the request rules (PIN, cooldown, account, limits, W6, balance,
// idempotency, races), sending (every Paystack outcome, never a new reference), the state machine with
// release-exactly-once, large-withdrawal review and authorisation. Paystack is faked
// (test/helpers/fakePaystack.js); failed/reversed results are simulated. Runs the real app against a
// THROWAWAY PostgreSQL database built from db/schema.sql (dropped afterwards).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
process.env.PAYMENT_PROVIDER = 'flutterwave';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_fake_for_tests';
delete process.env.PAYSTACK_DVA_PREFERRED_BANK;
const { Client } = require('pg');
const fake = require('./helpers/fakePaystack');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_withdraw_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let bcrypt; let svc; let pins; let reauth; let realFetch;
const PIN = '2580';

async function api(user, method, url, body, { csrf = true, grant, headers = {} } = {}) {
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const session = user && jwt.sign({ sub: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const cookies = [csrf ? `csrf_token=${csrfToken}` : null, session ? `token=${session}` : null, grant ? `reauth=${grant}` : null].filter(Boolean).join('; ');
  const response = await realFetch(`${base}${url}`, {
    method,
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrfToken } : {}),
      'X-Forwarded-For': `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`,
      ...(cookies ? { Cookie: cookies } : {}), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const setCookie = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  const g = (setCookie.find((c) => c.startsWith('reauth=')) || '').match(/^reauth=([^;]*)/);
  return { status: response.status, body: json, text, newGrant: g ? g[1] : null };
}
const uid = () => crypto.randomBytes(3).toString('hex');
const PASSWORD = 'correct horse battery';

async function makeUser({ role = 'user', phone = `+2348${crypto.randomInt(100000000, 999999999)}`, password = PASSWORD, spending = 0, earnings = 0 } = {}) {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,username,full_name,first_name,last_name,legal_name,role,email_verified,password_hash,phone)
     VALUES ($1,$2,'Ada Okafor','Ada','Okafor','Ada Okafor',$3,true,$4,$5) RETURNING id, email, role, token_version`,
    [`ada-${uid()}@example.com`, `ada_${uid()}`, role, password ? await bcrypt.hash(password, 4) : null, phone]);
  await db.query('INSERT INTO wallets(user_id, available_balance, earnings_balance) VALUES ($1,$2,$3)', [u.id, spending, earnings]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  return { ...u, phone };
}
async function account(u, { hold = false, status = 'verified' } = {}) {
  const { rows: [a] } = await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,account_last4,status,is_active,withdrawals_enabled_at,bank_provider,recipient_code)
     VALUES ($1,'Zenith Bank','057','1000000001','ADA OKAFOR',true,'0001',$2,true, now() + ($3 || ' hours')::interval,'paystack',$4) RETURNING *`,
    [u.id, status, hold ? '48' : '-1', `RCP_${uid()}${uid()}`]);
  return a;
}
const givePin = async (u, pin = PIN) => db.query('INSERT INTO withdrawal_pins(user_id,pin_hash) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING', [u.id, await bcrypt.hash(pin, 4)]);
async function ready(opts = {}) {                    // a member who can withdraw: account, PIN, ₦100,000 earnings
  const u = await makeUser({ earnings: 10000000, spending: 2000000, ...opts });
  const a = await account(u);
  await givePin(u);
  return { u, a };
}
const ask = (u, amount, { source = 'earnings', pin = PIN, key = crypto.randomUUID() } = {}) => svc.request(u, { amount, source, pin }, key);
const walletOf = async (u) => (await db.query('SELECT * FROM wallets WHERE user_id=$1', [u.id])).rows[0];
const row = async (id) => (await db.query('SELECT * FROM wallet_withdrawals WHERE id=$1', [id])).rows[0];
const ledgerOf = async (id) => (await db.query(`SELECT transaction_type, debit_account, credit_account, amount FROM financial_ledger WHERE reference_id=$1 ORDER BY id`, [id])).rows;
const notesOf = async (userId, type) => (await db.query('SELECT message FROM notifications WHERE user_id=$1 AND type=$2 ORDER BY created_at', [userId, type])).rows.map((r) => r.message);
const withPayouts = async (fn) => { process.env.PAYOUTS_ENABLED = 'true'; try { return await fn(); } finally { process.env.PAYOUTS_ENABLED = 'false'; } };
const finish = (id) => db.query(`UPDATE wallet_withdrawals SET status='successful' WHERE id=$1`, [id]);   // test shortcut (W6 allows one at a time)

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${TEST_DB}`); } catch (error) {
    available = false; console.warn(`[withdrawals] skipped: ${error.message}`); return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL); url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'http://localhost',
    WALLET_CHECKOUT_ENABLED: 'true', PAYOUTS_ENABLED: 'false', RUN_JOBS: 'false',
    SUBSCRIPTION_CREDENTIALS_KEY: crypto.randomBytes(32).toString('base64'), SUBSCRIPTION_CREDENTIALS_KEY_VERSION: '1',
    PAYOUT_FINGERPRINT_KEY: crypto.randomBytes(32).toString('hex'),
  });
  realFetch = global.fetch;
  fake.install(realFetch);
  jwt = require('jsonwebtoken');
  bcrypt = require('bcryptjs');
  db = require('../src/config/database');
  pool = db.pool;
  svc = require('../src/services/withdrawalService');
  pins = require('../src/services/pinService');
  reauth = require('../src/services/reauthService');
  const emailService = require('../src/services/emailService');
  emailService.isConfigured = () => true;
  emailService.sendConfirmationCode = async (to, name, code) => { codes.push({ to, code }); };
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
const codes = [];
test.after(async () => {
  if (realFetch) global.fetch = realFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`); } catch { /* none */ } finally { await admin.end().catch(() => {}); }
});
const it = (name, fn) => test(name, async (t) => { if (!available) return t.skip('PostgreSQL not available'); fake.reset(); await fn(); });

// ---- Fees (W2) --------------------------------------------------------------------------------------------
test('fee: Paystack bands plus stamp duty; the member receives the most possible and never pays more than asked', () => {
  const s = require('../src/services/withdrawalService');
  assert.equal(s.transferFee(500000), 1000);                     // ₦5,000 -> ₦10
  assert.equal(s.transferFee(500100), 2500);                     // ₦5,001 -> ₦25
  assert.equal(s.transferFee(1000000), 7500);                    // ₦10,000 -> ₦25 + ₦50 stamp duty
  assert.equal(s.transferFee(5000100), 10000);                   // > ₦50,000 -> ₦50 + ₦50
  assert.deepEqual(s.amountsFor(500000), { net: 499000, fee: 1000, debit: 500000 });
  assert.deepEqual(s.amountsFor(1000000), { net: 997500, fee: 2500, debit: 1000000 });   // ₦9,975 sent: no stamp duty
  assert.deepEqual(s.amountsFor(6000000), { net: 5990000, fee: 10000, debit: 6000000 });
  for (let requested = 500000; requested <= 6000000; requested += 2700) {
    const a = s.amountsFor(requested);
    assert.equal(a.net + a.fee, a.debit);
    assert.equal(a.fee, s.transferFee(a.net));
    assert.ok(a.debit <= requested && requested - a.debit < 5000, `${requested}: debit ${a.debit}`);
    for (let more = a.net + 1; more <= a.net + 60; more += 1) assert.ok(more + s.transferFee(more) > requested, `${requested}: a larger net ${more} fits`);
  }
});

// ---- Status and quote --------------------------------------------------------------------------------------
it('the Withdraw window status shows available vs pending, the account, PIN state, limits and why it is blocked', async () => {
  const u = await makeUser({ earnings: 1250000 });
  await db.query('UPDATE wallets SET pending_balance=400000 WHERE user_id=$1', [u.id]);
  let s = await svc.status(u.id);
  assert.equal(s.availableBalanceKobo, 1250000);
  assert.equal(s.pendingEarningsKobo, 400000);
  assert.equal(s.payoutAccount, null);
  assert.equal(s.hasPin, false);
  assert.deepEqual(s.limits, { minKobo: 500000, maxKobo: 50000000, remainingTodayKobo: 50000000, reviewAboveKobo: 20000000 });
  await account(u, { hold: true });
  s = await svc.status(u.id);
  assert.equal(s.blockReason, 'payout_change');
  assert.ok(s.blockedUntil > new Date());
  await db.query(`UPDATE users SET withdrawals_blocked_until = now() + interval '72 hours' WHERE id=$1`, [u.id]);
  s = await svc.status(u.id);
  assert.equal(s.blockReason, 'security_change');
  assert.ok(new Date(s.blockedUntil) - Date.now() > 70 * 3600000, 'the later of hold and cooldown');
  assert.ok(!JSON.stringify(s).includes('RCP_') && !JSON.stringify(s).includes('1000000001'), 'no recipient code or full number');
});

it('quote: server-side debit, fee and amount received; limits and balance give the spec\'s messages', async () => {
  const { u } = await ready();
  const q = await svc.quote(u.id, { amount: 10000, source: 'earnings' });
  assert.deepEqual([q.debitKobo, q.feeKobo, q.netKobo, q.requiresReview], [1000000, 2500, 997500, false]);
  assert.deepEqual(q.destination, { bankName: 'Zenith Bank', maskedNumber: '******0001', accountName: 'ADA OKAFOR' });
  await assert.rejects(svc.quote(u.id, { amount: 4999, source: 'earnings' }), { message: 'The minimum withdrawal is ₦5,000.' });
  await assert.rejects(svc.quote(u.id, { amount: 600000, source: 'earnings' }), /most you can withdraw at once is ₦500,000/);
  await assert.rejects(svc.quote(u.id, { amount: 100001, source: 'earnings' }), { message: 'You can withdraw up to ₦100,000 right now.' });
  await assert.rejects(svc.quote(u.id, { amount: 10.5, source: 'earnings' }), /whole naira/);
  const big = await makeUser({ earnings: 30000000 });
  await account(big);
  assert.equal((await svc.quote(big.id, { amount: 250000, source: 'earnings' })).requiresReview, true, 'above ₦200,000: reviewed first');
});

// ---- Request ----------------------------------------------------------------------------------------------
it('a request reserves the money atomically, records it everywhere and is idempotent', async () => {
  const { u, a } = await ready();
  const key = crypto.randomUUID();
  const w = await ask(u, 10000, { key });
  assert.equal(w.status, 'pending');
  assert.equal(w.displayStatus, 'processing');
  assert.match(w.reference, /^wd_[0-9a-f-]{36}$/);
  const again = await ask(u, 10000, { key });
  assert.equal(again.id, w.id);
  assert.equal(again.repeated, true);
  const wallet = await walletOf(u);
  assert.equal(wallet.earnings_balance, 10000000 - 1000000);
  assert.equal(wallet.reserved_balance, 1000000);
  const r = await row(w.id);
  assert.deepEqual([r.amount, r.fee, r.net_amount, r.recipient_code, r.provider, r.withdrawal_account_id], [1000000, 2500, 997500, a.recipient_code, 'paystack', a.id]);
  assert.deepEqual((await ledgerOf(w.id)).map((l) => l.transaction_type), ['withdrawal_reserve']);
  const hist = (await db.query('SELECT from_status, to_status, source FROM withdrawal_status_history WHERE withdrawal_id=$1', [w.id])).rows;
  assert.deepEqual(hist, [{ from_status: null, to_status: 'pending', source: 'api' }]);
  assert.match((await notesOf(u.id, 'withdrawal_requested'))[0], /^₦10,000 withdrawal to Zenith Bank \*\*\*\*\*\*0001 requested\. If this wasn't you, change your password and contact support now\.$/);
  assert.equal(fake.state.calls.filter((c) => c.path === '/transfer').length, 0, 'transfers are off: nothing sent');
});

it('request checks: admin, PIN, cooldown, account, amount, limits, one at a time, debts and balance', async () => {
  const admin = await makeUser({ role: 'admin', earnings: 10000000 });
  await assert.rejects(ask(admin, 10000), { code: 'ADMIN_NO_WITHDRAW' });
  const { u } = await ready();
  await assert.rejects(svc.request(u, { amount: 10000, source: 'earnings', pin: PIN }, 'not-a-uuid'), { code: 'IDEMPOTENCY_KEY' });
  await assert.rejects(ask(u, 10000, { pin: '1111' }), { code: 'PIN_WRONG', message: 'Incorrect PIN. You have 4 attempts left.' });
  await db.query(`UPDATE users SET withdrawals_blocked_until = now() + interval '1 hour' WHERE id=$1`, [u.id]);
  await assert.rejects(ask(u, 10000), { code: 'SECURITY_COOLDOWN' });
  await db.query('UPDATE users SET withdrawals_blocked_until = NULL WHERE id=$1', [u.id]);
  await assert.rejects(ask(u, 4000), { code: 'BELOW_MINIMUM' });
  await assert.rejects(ask(u, 600000), { code: 'ABOVE_MAXIMUM' });
  const first = await ask(u, 10000);
  await assert.rejects(ask(u, 10000), { code: 'WITHDRAWAL_IN_PROGRESS' });
  await finish(first.id);
  // Daily limit (W3), lowered through the admin setting for this check.
  const settings = require('../src/config/settings');
  await settings.setSetting('daily_withdrawal_limit', 1500000, null);
  try {
    await assert.rejects(ask(u, 10000), { code: 'DAILY_LIMIT', message: 'You can withdraw up to ₦5,000 more today.' });
  } finally { await settings.setSetting('daily_withdrawal_limit', 50000000, null); }
  const noAccount = await makeUser({ earnings: 1000000 });
  await givePin(noAccount);
  await assert.rejects(ask(noAccount, 6000), { code: 'NO_PAYOUT_ACCOUNT' });
  const review = await makeUser({ earnings: 1000000 });
  await givePin(review);
  await account(review, { status: 'pending_review' });
  await assert.rejects(ask(review, 6000), { code: 'PAYOUT_ACCOUNT_NOT_VERIFIED' });
  const held = await makeUser({ earnings: 1000000 });
  await givePin(held);
  await account(held, { hold: true });
  await assert.rejects(ask(held, 6000), { code: 'ACCOUNT_COOLING_OFF' });
  const old = await makeUser({ earnings: 1000000 });
  await givePin(old);
  await db.query(`INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,account_last4,status,is_active,withdrawals_enabled_at)
                  VALUES ($1,'Old Bank','044','1234567890','ADA OKAFOR',true,'7890','verified',true, now() - interval '1 day')`, [old.id]);
  await assert.rejects(ask(old, 6000), { code: 'PAYOUT_ACCOUNT_NEEDS_UPDATE' }, 'a Flutterwave-era account must be added again');
  const poor = await makeUser({ earnings: 600000 });
  await givePin(poor);
  await account(poor);
  await assert.rejects(ask(poor, 7000), { code: 'INSUFFICIENT_FUNDS', message: 'You can withdraw up to ₦6,000 right now.' });
  await assert.rejects(ask(poor, 6000, { source: 'spending' }), { code: 'INSUFFICIENT_FUNDS' }, 'Spending is a separate balance');
});

it('two requests at the same moment: only one succeeds and the balance never goes negative', async () => {
  const { u } = await ready();
  await db.query('UPDATE wallets SET earnings_balance=1500000 WHERE user_id=$1', [u.id]);
  const results = await Promise.allSettled([ask(u, 10000), ask(u, 10000), ask(u, 10000)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => ['WITHDRAWAL_IN_PROGRESS', 'INSUFFICIENT_FUNDS'].includes(r.reason.code)));
  const w = await walletOf(u);
  assert.equal(w.earnings_balance, 500000);
  assert.equal(w.reserved_balance, 1000000);
});

it('through the API: CSRF, sign-in and strict bodies (the browser can\'t send fees, recipients or accounts)', async () => {
  const { u } = await ready();
  const key = crypto.randomUUID();
  assert.equal((await api(null, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { headers: { 'Idempotency-Key': key } })).status, 401);
  assert.equal((await api(u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { csrf: false, headers: { 'Idempotency-Key': key } })).status, 403);
  // (5 confirms per hour per user, so the tampering checks use a second member)
  const t = await ready();
  for (const extra of [{ fee: 0 }, { recipient: 'RCP_evil' }, { accountId: crypto.randomUUID() }, { userId: crypto.randomUUID() }]) {
    const res = await api(t.u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN, ...extra }, { headers: { 'Idempotency-Key': crypto.randomUUID() } });
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
  const ok = await api(u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { headers: { 'Idempotency-Key': key } });
  assert.equal(ok.status, 201);
  assert.ok(!ok.text.includes('RCP_') && !ok.text.includes(PIN), 'no recipient code or PIN in the response');
  const repeat = await api(u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { headers: { 'Idempotency-Key': key } });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.id, ok.body.id);
  const other = await makeUser();
  assert.deepEqual((await api(other, 'GET', '/api/wallet/withdrawals')).body, [], 'never another member\'s withdrawals');
  assert.equal((await api(u, 'GET', '/api/wallet/withdrawals')).body[0].destination, 'Zenith Bank ******0001');
  const st = await api(u, 'GET', '/api/wallet/withdraw/status');
  assert.equal(st.body.inflightWithdrawal, true);
  assert.equal(st.body.blockReason, 'inflight');
});

// ---- PIN (Part 4A) ----------------------------------------------------------------------------------------
it('PIN: weak PINs refused, stored only as a hash, 5 wrong tries lock it (with an alert), a correct one resets the count', async () => {
  const u = await makeUser({ phone: '+2348031234567', earnings: 10000000 });
  await account(u);
  for (const weak of ['0000', '1111', '1234', '4321', '0123', '9876', '4567']) assert.throws(() => pins.checkStrength(weak, u.phone), { code: 'PIN_WEAK' });
  assert.throws(() => pins.checkStrength('12a4', null), { code: 'PIN_INVALID' });
  assert.equal(pins.checkStrength('2580', u.phone), '2580');
  const grant = (await api(u, 'POST', '/api/settings/confirm', { purpose: 'pin_set', password: PASSWORD })).newGrant;
  assert.equal((await api(u, 'POST', '/api/settings/pin', { pin: '2580', confirmPin: '2580' })).body.code, 'CONFIRM_REQUIRED', 'setting a PIN needs "Confirm it\'s you"');
  assert.equal((await api(u, 'POST', '/api/settings/pin', { pin: '4567', confirmPin: '4567' }, { grant })).body.code, 'PIN_WEAK');
  const set = await api(u, 'POST', '/api/settings/pin', { pin: '2580', confirmPin: '2580' }, { grant: (await api(u, 'POST', '/api/settings/confirm', { purpose: 'pin_set', password: PASSWORD })).newGrant });
  assert.equal(set.status, 201);
  const { rows: [p] } = await db.query('SELECT pin_hash FROM withdrawal_pins WHERE user_id=$1', [u.id]);
  assert.match(p.pin_hash, /^\$2[aby]\$/);
  assert.ok(!p.pin_hash.includes('2580'));
  assert.ok((await notesOf(u.id, 'security_alert')).some((m) => /withdrawal PIN was set/.test(m)));
  await assert.rejects(ask(u, 10000, { pin: '1111' }), { message: 'Incorrect PIN. You have 4 attempts left.' });
  await ask(u, 10000).then((w) => finish(w.id));                                    // correct PIN resets the count
  assert.equal((await db.query('SELECT failed_attempts FROM withdrawal_pins WHERE user_id=$1', [u.id])).rows[0].failed_attempts, 0);
  for (let i = 4; i >= 1; i -= 1) await assert.rejects(ask(u, 10000, { pin: '1111' }), { message: `Incorrect PIN. You have ${i} attempt${i === 1 ? '' : 's'} left.` });
  await assert.rejects(ask(u, 10000, { pin: '1111' }), { code: 'PIN_LOCKED' });
  await assert.rejects(ask(u, 10000), { code: 'PIN_LOCKED' }, 'even the right PIN is refused once locked');
  assert.ok((await notesOf(u.id, 'security_alert')).some((m) => /withdrawal PIN was locked after several wrong attempts/.test(m)));
  assert.equal((await svc.status(u.id)).blockReason, 'pin_locked');
});

it('PIN change needs the current PIN (no cooldown); reset needs password + emailed code, unlocks and starts the cooldown', async () => {
  const { u } = await ready();
  assert.equal((await api(u, 'POST', '/api/settings/pin/change', { currentPin: '1111', pin: '3691', confirmPin: '3691' })).body.code, 'PIN_WRONG');
  const changed = await api(u, 'POST', '/api/settings/pin/change', { currentPin: PIN, pin: '3691', confirmPin: '3691' });
  assert.equal(changed.status, 200);
  assert.equal((await db.query('SELECT withdrawals_blocked_until FROM users WHERE id=$1', [u.id])).rows[0].withdrawals_blocked_until, null, 'a normal change starts no cooldown');
  await db.query(`UPDATE withdrawal_pins SET locked_at=now(), failed_attempts=5 WHERE user_id=$1`, [u.id]);
  // Password alone is not enough for a reset; an emailed code is also needed.
  assert.ok(['WRONG_CODE', 'CODE_EXPIRED'].includes((await api(u, 'POST', '/api/settings/confirm', { purpose: 'pin_reset', password: PASSWORD })).body.code));
  codes.length = 0;
  assert.equal((await api(u, 'POST', '/api/settings/confirm/code', { purpose: 'pin_reset' })).status, 200, 'password accounts get a code for a PIN reset');
  assert.equal((await api(u, 'POST', '/api/settings/confirm/code', { purpose: 'pin_set' })).body.code, 'USE_PASSWORD', '…but not for other purposes');
  const code = codes.pop().code;
  const grant = (await api(u, 'POST', '/api/settings/confirm', { purpose: 'pin_reset', password: PASSWORD, code })).newGrant;
  assert.ok(grant);
  const reset = await api(u, 'POST', '/api/settings/pin/reset', { pin: '7413', confirmPin: '7413' }, { grant });
  assert.equal(reset.status, 200);
  assert.match(reset.body.message, /withdrawals are paused until/);
  const { rows: [p] } = await db.query('SELECT failed_attempts, locked_at FROM withdrawal_pins WHERE user_id=$1', [u.id]);
  assert.deepEqual([p.failed_attempts, p.locked_at], [0, null]);
  await assert.rejects(ask(u, 10000, { pin: '7413' }), { code: 'SECURITY_COOLDOWN' }, 'the reset starts the 24h cooldown');
});

it('a Google-only member resets a locked PIN with an emailed code alone', async () => {
  const u = await makeUser({ password: null, earnings: 1000000 });
  await account(u);
  await givePin(u);
  await db.query(`UPDATE withdrawal_pins SET locked_at=now() WHERE user_id=$1`, [u.id]);
  codes.length = 0;
  await api(u, 'POST', '/api/settings/confirm/code', { purpose: 'pin_reset' });
  const grant = (await api(u, 'POST', '/api/settings/confirm', { purpose: 'pin_reset', code: codes.pop().code })).newGrant;
  assert.equal((await api(u, 'POST', '/api/settings/pin/reset', { pin: '3691', confirmPin: '3691' }, { grant })).status, 200);
});

it('the payout_account grant from the Withdraw window also covers setting the first PIN (once)', async () => {
  const u = await makeUser();
  const grant = (await api(u, 'POST', '/api/settings/confirm', { purpose: 'payout_account', password: PASSWORD })).newGrant;
  await db.withTransaction((c) => reauth.consume(c, u.id, 'payout_account', grant));   // used to save the account
  assert.equal((await api(u, 'POST', '/api/settings/pin', { pin: '2580', confirmPin: '2580' }, { grant })).status, 201);
});

// ---- Sending: every Paystack outcome (§5.5) --------------------------------------------------------------------
it('sent after the reservation: processing, never "successful" from the initiate call, the same reference', async () => {
  const { u } = await ready();
  fake.state.transferMode = 'success';                       // test mode often answers 'success' at once
  const w = await withPayouts(() => ask(u, 10000));
  assert.equal(w.status, 'processing', 'only a verified webhook or Verify Transfer finalises');
  const r = await row(w.id);
  assert.match(r.transfer_code, /^TRF_/);
  const call = fake.state.calls.find((c) => c.path === '/transfer');
  assert.deepEqual([call.body.reference, call.body.amount, call.body.recipient, call.body.source, call.body.currency], [w.reference, 997500, r.recipient_code, 'balance', 'NGN']);
  assert.equal((await walletOf(u)).reserved_balance, 1000000, 'still reserved until final');
});

it('low Paystack balance (W5-A): stays pending and reserved, admins alerted once, retried later with the same reference', async () => {
  const admin = await makeUser({ role: 'admin' });
  const { u } = await ready();
  fake.state.transferMode = 'low_balance';
  const w = await withPayouts(() => ask(u, 10000));
  const r = await row(w.id);
  assert.equal(r.status, 'pending');
  assert.ok(new Date(r.next_attempt_at) - Date.now() > 25 * 60000);
  assert.equal((await walletOf(u)).reserved_balance, 1000000);
  assert.ok((await notesOf(admin.id, 'paystack_balance_low')).length === 1);
  fake.state.transferMode = 'pending';
  await withPayouts(() => svc.send(w.id, 'reconcile'));
  const calls = fake.state.calls.filter((c) => c.path === '/transfer');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.reference, calls[1].body.reference, 'never a new reference');
  assert.equal((await row(w.id)).status, 'processing');
});

it('an unclear send (timeout/5xx) stays pending and uncertain; nothing is released or resent with a new reference', async () => {
  const { u } = await ready();
  fake.state.transferMode = 'uncertain';
  const w = await withPayouts(() => ask(u, 10000));
  const r = await row(w.id);
  assert.deepEqual([r.status, r.initiation_uncertain, r.reference], ['pending', true, w.reference]);
  assert.equal((await walletOf(u)).reserved_balance, 1000000);
});

it('refused bank details: verified first, then failed and the money returned once, with a note to check the account', async () => {
  const { u } = await ready();
  fake.state.transferMode = 'bad_bank';
  const w = await withPayouts(() => ask(u, 10000));
  assert.equal((await row(w.id)).status, 'failed');
  assert.ok(fake.state.calls.some((c) => c.path === `/transfer/verify/${w.reference}`), 'checked whether Paystack had it first');
  const wallet = await walletOf(u);
  assert.equal(wallet.earnings_balance, 10000000);
  assert.equal(wallet.reserved_balance, 0);
  assert.match((await notesOf(u.id, 'withdrawal_returned'))[0], /couldn't be completed\. The money is back in your Earnings balance\. Please check your payout account in Settings\./);
});

it('a duplicate-reference refusal adopts the transfer Paystack already has', async () => {
  const { u } = await ready();
  fake.state.transferMode = 'duplicate';
  const key = crypto.randomUUID();
  const w = await svc.request(u, { amount: 10000, source: 'earnings', pin: PIN }, key);    // transfers off: reserved only
  fake.state.transfers[w.reference] = { reference: w.reference, amount: 997500, currency: 'NGN', recipient: (await row(w.id)).recipient_code, status: 'success', transfer_code: 'TRF_x' };
  await withPayouts(() => svc.send(w.id));
  assert.equal((await row(w.id)).status, 'successful');
});

it('OTP still on: processing, admins told to switch it off, never finalised', async () => {
  const admin = await makeUser({ role: 'admin' });
  const { u } = await ready();
  fake.state.transferMode = 'otp';
  const w = await withPayouts(() => ask(u, 10000));
  assert.equal((await row(w.id)).status, 'processing');
  assert.ok((await notesOf(admin.id, 'transfer_otp')).length >= 1);
});

// ---- State machine and release-once (§7.5, §7.6, §9) ------------------------------------------------------------
it('success via a verified event: paid, reservation cleared, ledger written once; a repeat changes nothing', async () => {
  const { u } = await ready();
  const w = await withPayouts(() => ask(u, 10000));
  fake.state.transfers[w.reference].status = 'success';
  await svc.handleTransferEvent({ reference: w.reference });
  await svc.handleTransferEvent({ reference: w.reference });
  assert.equal((await row(w.id)).status, 'successful');
  assert.equal((await walletOf(u)).reserved_balance, 0);
  assert.deepEqual((await ledgerOf(w.id)).map((l) => [l.transaction_type, l.amount]), [['withdrawal_reserve', 1000000], ['withdrawal_sent', 997500], ['withdrawal_fee', 2500]]);
  assert.match((await notesOf(u.id, 'withdrawal_paid'))[0], /^₦9,975 has been sent to Zenith Bank \*\*\*\*\*\*0001\. It may take a few minutes to reflect in your account\.$/);
});

it('failed then reversed (and duplicates): the money is returned exactly once', async () => {
  const { u } = await ready();
  const w = await withPayouts(() => ask(u, 10000));
  fake.state.transfers[w.reference].status = 'failed';
  await svc.handleTransferEvent({ reference: w.reference });
  await svc.handleTransferEvent({ reference: w.reference });
  fake.state.transfers[w.reference].status = 'reversed';
  await svc.handleTransferEvent({ reference: w.reference });
  assert.equal((await row(w.id)).status, 'failed', 'failed is final');
  const wallet = await walletOf(u);
  assert.equal(wallet.earnings_balance, 10000000);
  assert.equal(wallet.reserved_balance, 0);
  assert.equal((await ledgerOf(w.id)).filter((l) => l.transaction_type === 'withdrawal_release').length, 1);
  assert.equal((await notesOf(u.id, 'withdrawal_returned')).length, 1);
});

it('reversed after success: money returned once (fee included), admins told; a second reversal does nothing', async () => {
  const admin = await makeUser({ role: 'admin' });
  const { u } = await ready();
  const w = await withPayouts(() => ask(u, 10000));
  fake.state.transfers[w.reference].status = 'success';
  await svc.handleTransferEvent({ reference: w.reference });
  fake.state.transfers[w.reference].status = 'reversed';
  await svc.handleTransferEvent({ reference: w.reference });
  await svc.handleTransferEvent({ reference: w.reference });
  assert.equal((await row(w.id)).status, 'reversed');
  const wallet = await walletOf(u);
  assert.equal(wallet.earnings_balance, 10000000, 'the whole ₦10,000 back, fee included');
  assert.equal(wallet.reserved_balance, 0);
  assert.equal((await ledgerOf(w.id)).filter((l) => l.transaction_type === 'withdrawal_release').length, 1);
  assert.ok((await notesOf(admin.id, 'withdrawal_reversed')).length >= 1);
});

it('events are only hints: unknown references ignored, mismatches change no money, unclear verify retries later', async () => {
  const admin = await makeUser({ role: 'admin' });
  assert.deepEqual(await svc.handleTransferEvent({ reference: 'wd_00000000-0000-4000-8000-000000000000' }), { ignored: true });
  assert.deepEqual(await svc.handleTransferEvent({ reference: 'someone-elses-ref' }), { ignored: true });
  const { u } = await ready();
  const w = await withPayouts(() => ask(u, 10000));
  fake.state.transfers[w.reference] = { ...fake.state.transfers[w.reference], status: 'success', amount: 999999 };
  assert.deepEqual(await svc.handleTransferEvent({ reference: w.reference }), { mismatch: true });
  assert.equal((await row(w.id)).status, 'processing');
  assert.equal((await walletOf(u)).reserved_balance, 1000000);
  assert.ok((await notesOf(admin.id, 'withdrawal_mismatch')).length >= 1);
  fake.state.verifyMode = 'uncertain';
  await assert.rejects(svc.handleTransferEvent({ reference: w.reference }), { code: 'PAYSTACK_UNCERTAIN' });
});

test('the state machine allows only the spec\'s transitions', () => {
  const { NEXT, FROM_PAYSTACK } = require('../src/services/withdrawalService');
  assert.deepEqual(NEXT, {
    pending: ['processing', 'failed', 'rejected'], processing: ['successful', 'failed', 'reversed', 'rejected'],
    successful: ['reversed'], failed: [], reversed: [], rejected: [],
  });
  assert.deepEqual(FROM_PAYSTACK, {
    pending: 'processing', received: 'processing', queued: 'processing', otp: 'processing', success: 'successful',
    failed: 'failed', abandoned: 'failed', blocked: 'failed', rejected: 'rejected', reversed: 'reversed',
  });
});

// ---- Large-withdrawal review (§5.7) ------------------------------------------------------------------------
it('above ₦200,000: reserved, not sent, under review; approve sends with the same reference; reject returns once', async () => {
  const adminA = await makeUser({ role: 'admin' });
  const adminB = await makeUser({ role: 'admin' });
  const { u } = await ready({ earnings: 60000000 });
  const w = await withPayouts(() => ask(u, 250000));
  assert.equal(w.displayStatus, 'under_review');
  assert.equal(fake.state.calls.filter((c) => c.path === '/transfer').length, 0, 'no Paystack call before approval');
  assert.ok((await notesOf(adminA.id, 'withdrawal_review')).length >= 1);
  assert.match((await notesOf(u.id, 'withdrawal_under_review'))[0], /checked by our team before sending/);
  assert.equal((await api(u, 'POST', `/api/admin/withdrawals/${w.id}/review`, { action: 'approve' })).status, 403, 'members can\'t review');
  assert.equal((await api(adminA, 'POST', `/api/admin/withdrawals/${w.id}/review`, { action: 'reject' })).status, 400, 'a reason is required to reject');
  const ok = await withPayouts(() => api(adminA, 'POST', `/api/admin/withdrawals/${w.id}/review`, { action: 'approve' }));
  assert.equal(ok.status, 200);
  const sent = fake.state.calls.filter((c) => c.path === '/transfer');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.reference, w.reference, 'sent with the original reference');
  assert.equal((await row(w.id)).status, 'processing');
  assert.equal((await api(adminB, 'POST', `/api/admin/withdrawals/${w.id}/review`, { action: 'approve' })).status, 409, 'decided once');

  const v = await ready({ earnings: 60000000 });
  const big = await ask(v.u, 300000);
  const rej = await api(adminB, 'POST', `/api/admin/withdrawals/${big.id}/review`, { action: 'reject', note: 'Unusual activity on this account' });
  assert.equal(rej.status, 200);
  const r = await row(big.id);
  assert.deepEqual([r.status, r.review_decision, r.reviewed_by], ['rejected', 'rejected', adminB.id]);
  assert.equal((await walletOf(v.u)).earnings_balance, 60000000, 'money returned');
  assert.match((await notesOf(v.u.id, 'withdrawal_returned'))[0], /wasn't processed: Unusual activity on this account\. The money is back in your Earnings balance\./);
});

// ---- Reconciliation job (Part 8) --------------------------------------------------------------------------
const quiet = (id, minutes = 6) => db.query(`UPDATE wallet_withdrawals SET updated_at = now() - make_interval(mins => $2) WHERE id=$1`, [id, minutes]);
const due = (id) => db.query(`UPDATE wallet_withdrawals SET next_attempt_at = now() - interval '1 minute' WHERE id=$1`, [id]);

it('reconcile settles a processing withdrawal whose webhook never came', async () => {
  const { u } = await ready();
  const w = await withPayouts(() => ask(u, 10000));
  fake.state.transfers[w.reference].status = 'success';
  await quiet(w.id);
  await svc.reconcile();
  assert.equal((await row(w.id)).status, 'successful');
  assert.equal((await walletOf(u)).reserved_balance, 0);
  const hist = (await db.query(`SELECT source FROM withdrawal_status_history WHERE withdrawal_id=$1 AND to_status='successful'`, [w.id])).rows;
  assert.deepEqual(hist, [{ source: 'reconcile' }]);
});

it('reconcile after an unclear send: adopts the transfer if Paystack has it, otherwise resends with the SAME reference', async () => {
  const a = await ready();
  fake.state.transferMode = 'uncertain';
  const wa = await withPayouts(() => ask(a.u, 10000));
  fake.state.transfers[wa.reference] = { reference: wa.reference, amount: 997500, currency: 'NGN', recipient: (await row(wa.id)).recipient_code, status: 'pending', transfer_code: 'TRF_a' };
  fake.state.transferMode = 'pending';
  await due(wa.id);
  fake.state.calls.length = 0;
  await withPayouts(() => svc.reconcile());
  assert.equal((await row(wa.id)).status, 'processing', 'adopted, not sent again');
  assert.equal(fake.state.calls.filter((c) => c.path === '/transfer' && c.body.reference === wa.reference).length, 0);

  const b = await ready();
  fake.state.transferMode = 'uncertain';
  const wb = await withPayouts(() => ask(b.u, 10000));
  fake.state.transferMode = 'pending';
  await due(wb.id);
  fake.state.calls.length = 0;
  await withPayouts(() => svc.reconcile());
  const resent = fake.state.calls.filter((c) => c.path === '/transfer' && c.body.reference === wb.reference);
  assert.equal(resent.length, 1);
  assert.equal(resent[0].body.reference, wb.reference, 'same reference');
  assert.ok(fake.state.calls.findIndex((c) => c.path === `/transfer/verify/${wb.reference}`) < fake.state.calls.findIndex((c) => c.path === '/transfer' && c.body.reference === wb.reference), 'verified before resending');
  assert.equal((await row(wb.id)).status, 'processing');
});

it('reconcile retries a low-balance withdrawal only when the balance allows; sends due ones only while payouts are on', async () => {
  const admin = await makeUser({ role: 'admin' });
  const { u } = await ready();
  fake.state.transferMode = 'low_balance';
  const w = await withPayouts(() => ask(u, 10000));
  fake.state.transferMode = 'pending';
  fake.state.balance = 500000;                                // still too low for ₦10,000
  await due(w.id);
  await db.query('UPDATE wallet_withdrawals SET last_alert_at = NULL WHERE id=$1', [w.id]);
  fake.state.calls.length = 0;
  await withPayouts(() => svc.reconcile());
  assert.equal(fake.state.calls.filter((c) => c.path === '/transfer' && c.body.reference === w.reference).length, 0, 'not resent while the balance is short');
  assert.ok((await notesOf(admin.id, 'paystack_balance_low')).length >= 1);
  fake.state.balance = 100000000;
  await due(w.id);
  await withPayouts(() => svc.reconcile());
  assert.equal((await row(w.id)).status, 'processing');

  const v = await ready();
  const waiting = await ask(v.u, 10000);                      // payouts off: reserved, not sent
  await svc.reconcile();
  assert.equal((await row(waiting.id)).status, 'pending');
  await withPayouts(() => svc.reconcile());
  assert.equal((await row(waiting.id)).status, 'processing', 'sent once payouts are switched on');
});

it('reconcile never sends a withdrawal waiting for review, and leaves finished ones alone', async () => {
  const { u } = await ready({ earnings: 60000000 });
  const big = await ask(u, 250000);
  await withPayouts(() => svc.reconcile());
  assert.equal((await row(big.id)).status, 'pending');
  assert.equal(fake.state.calls.filter((c) => c.path === '/transfer' && c.body.reference === big.reference).length, 0);
});

it('reconcile alerts admins about transfers still processing after 2 hours and stuck after 24 hours (once per period)', async () => {
  const admin = await makeUser({ role: 'admin' });
  const { u } = await ready();
  const w = await withPayouts(() => ask(u, 10000));
  await db.query(`UPDATE wallet_withdrawals SET created_at = now() - interval '25 hours' WHERE id=$1`, [w.id]);
  await quiet(w.id);
  await svc.reconcile();
  await quiet(w.id);
  await svc.reconcile();
  assert.equal((await notesOf(admin.id, 'transfer_stuck')).length, 1, 'alerted once, not every run');
  assert.equal((await row(w.id)).status, 'processing', 'never finalised without a result');
});

test('Withdraw window: status tells it which steps to show; pages carry the window and the Settings PIN section', async (t) => {
  if (!available) return t.skip('no PostgreSQL server');
  // A brand-new member: no legal name, no account, no PIN; Google-only accounts confirm with a code.
  const fresh = await makeUser({ password: null });
  await db.query('UPDATE users SET legal_name=NULL WHERE id=$1', [fresh.id]);
  let s = (await api(fresh, 'GET', '/api/wallet/withdraw/status')).body;
  assert.equal(s.legalNameSet, false);
  assert.equal(s.confirmMethod, 'email_code');
  assert.equal(s.payoutAccount, null);
  assert.equal(s.rejectedAccount, null);
  assert.equal(s.hasPin, false);
  assert.equal(typeof s.changeHoldHours, 'number');

  // An account an admin turned down is reported (with its reason) while there is no active account.
  const turned = await makeUser();
  await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,account_last4,status,is_active,
            withdrawals_enabled_at,review_reason,reviewed_by,reviewed_at)
     VALUES ($1,'Zenith Bank','057','1000000009','SOMEONE ELSE',true,'0009','rejected',false,now(),'Account belongs to someone else',$1,now())`, [turned.id]);
  s = (await api(turned, 'GET', '/api/wallet/withdraw/status')).body;
  assert.equal(s.confirmMethod, 'password');
  assert.equal(s.legalNameSet, true);
  assert.deepEqual(s.rejectedAccount, { bankName: 'Zenith Bank', maskedNumber: '******0009', reason: 'Account belongs to someone else' });

  // Pages: the window (no old dialog), its script after the shared flow helpers, no secrets in markup.
  const { u } = await ready();
  for (const url of ['/home/earnings', '/home/transactions']) {
    const html = (await api(u, 'GET', url, undefined, { csrf: false })).text;
    assert.match(html, /data-withdraw-window/, url);
    assert.doesNotMatch(html, /data-withdraw-dialog/, url);
    assert.match(html, /payout-flow\.js[\s\S]*withdraw-window\.js/, url);
    assert.match(html, /maxlength="4"/, url);
    assert.doesNotMatch(html, /RCP_|recipient_code/, url);
  }
  const security = (await api(u, 'GET', '/home/settings/security', undefined, { csrf: false })).text;
  assert.match(security, /Withdrawal PIN/);
  assert.match(security, /data-form="pin-change"/);
  assert.match(security, /data-form="pin-reset"/);
  assert.doesNotMatch(security, /data-form="pin-set"/);
  // A PIN reset on a password account asks for the password AND an emailed code (§4A.4).
  const reset = security.slice(security.indexOf('data-form="pin-reset"'));
  assert.match(reset.slice(0, reset.indexOf('</form>')), /name="password"[\s\S]*name="code"/);
  const none = (await api(fresh, 'GET', '/home/settings/security', undefined, { csrf: false })).text;
  assert.match(none, /data-form="pin-set"/);
});

test('a Paystack rate limit or outage while checking an account is not reported as wrong bank details', async (t) => {
  if (!available) return t.skip('no PostgreSQL server');
  const u = await makeUser();
  fake.state.names['3141592653'] = 'ADA OKAFOR';
  fake.state.resolveMode = 'limited';
  try {
    const r = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '057', accountNumber: '3141592653' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'BANK_CHECK_UNAVAILABLE');
    assert.match(r.body.error, /try again in a few minutes/);
  } finally { fake.state.resolveMode = 'normal'; }
  const ok = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '057', accountNumber: '3141592653' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.accountName, 'ADA OKAFOR');
  // An account Paystack can't resolve is still the member's to fix (422).
  const bad = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '057', accountNumber: '2718281828' });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.code, 'BANK_RESOLUTION_FAILED');
});

test("a transfer Paystack rejects (approval URL said no) is returned with a plain message; Paystack's wording stays internal", async (t) => {
  if (!available) return t.skip('no PostgreSQL server');
  const { u } = await ready();
  const w = await withPayouts(() => ask(u, 6000));
  const r = await row(w.id);
  assert.equal(r.status, 'processing');
  await svc.adopt(w.id, { status: 'rejected', amount: Number(r.net_amount), currency: 'NGN', reference: r.reference, recipient: { recipient_code: r.recipient_code } }, 'reconcile');
  assert.equal((await row(w.id)).status, 'rejected');
  assert.equal((await row(w.id)).failure_reason, 'Paystack status: rejected', 'kept for admins');
  const [note] = await notesOf(u.id, 'withdrawal_returned');
  assert.equal(note, "Your withdrawal of ₦6,000 wasn't processed. The money is back in your Earnings balance.");
});

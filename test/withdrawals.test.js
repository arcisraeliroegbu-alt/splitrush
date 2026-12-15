// Manual withdrawals (design/WITHDRAWALS.md v2.0 §7, §8, §11): the wallet/Withdraw status and its reasons,
// the review quote (no fee), the request rules (PIN, cooldown, account and its 24h wait, limits, one open
// request, debts, balance, idempotency, races), and the admin side (approve with a bank reference, reject
// with a reason, mark failed, each moving money exactly once; CSV export). Nothing is ever sent to
// Paystack; its bank list and name lookup are faked (test/helpers/fakePaystack.js). Runs the real app against a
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
  const session = user && jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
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
const finish = (id) => db.query(`UPDATE wallet_withdrawals SET status='completed', bank_reference='TEST-REF' WHERE id=$1`, [id]);   // test shortcut (one open request at a time)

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
  await require('./support/adminSessions').trustTestAdmins(schema);
  await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'http://localhost',
    WALLET_CHECKOUT_ENABLED: 'true', PAYOUTS_ENABLED: 'true', RUN_JOBS: 'false',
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

// ---- Status (§4) and quote (§7 Screen B) ---------------------------------------------------------------------
it('status: balances in kobo (pending and frozen apart), the account, and the first reason the Withdraw button is disabled', async () => {
  const u = await makeUser({ earnings: 1250000 });
  await db.query('UPDATE wallets SET pending_balance=400000, reserved_balance=100000 WHERE user_id=$1', [u.id]);
  let s = await svc.status(u.id);
  assert.equal(s.availableBalanceKobo, 1250000);
  assert.equal(s.pendingEarningsKobo, 400000);
  assert.equal(s.frozenKobo, 100000, 'frozen = money set aside for requested withdrawals (+ earnings held by a case)');
  assert.deepEqual(s.limits, { minKobo: 500000, maxKobo: 20000000, remainingTodayKobo: 20000000 });
  assert.deepEqual([s.feeKobo, s.payoutTimeText, s.accountWaitHours, s.confirmMethod], [0, 'within 24 hours', 24, 'email_code']);
  assert.deepEqual([s.canWithdraw, s.blockReason, s.blockReasonText], [false, 'no_account', 'Add a bank account to withdraw.']);
  await account(u, { hold: true });
  s = await svc.status(u.id);
  assert.equal(s.blockReason, 'account_waiting');
  assert.match(s.blockReasonText, /^Your new bank account will be usable from /);
  await db.query(`UPDATE withdrawal_accounts SET withdrawals_enabled_at = now() - interval '1 minute' WHERE user_id=$1`, [u.id]);
  assert.equal((await svc.status(u.id)).canWithdraw, true);
  await db.query(`UPDATE users SET withdrawals_blocked_until = now() + interval '3 hours' WHERE id=$1`, [u.id]);
  assert.equal((await svc.status(u.id)).blockReason, 'security_change');
  await db.query('UPDATE users SET withdrawals_blocked_until = NULL WHERE id=$1', [u.id]);
  process.env.PAYOUTS_ENABLED = 'false';
  try {
    s = await svc.status(u.id);
    assert.deepEqual([s.blockReason, s.requestsOpen], ['paused', false]);
  } finally { process.env.PAYOUTS_ENABLED = 'true'; }
  const low = await makeUser({ earnings: 400000 });
  await account(low);
  assert.deepEqual([(await svc.status(low.id)).blockReason, (await svc.status(low.id)).blockReasonText], ['below_minimum', 'The minimum withdrawal is ₦5,000.00.']);
  // (The debt block is covered end to end in access-payouts-integration.test.js.)
  assert.ok(!JSON.stringify(s).includes('1000000001'), 'never the full account number');
});

it('quote: no fee (SplitRush pays it), the member receives the full amount; limits and balance give the spec\'s messages', async () => {
  const { u } = await ready();
  const q = await svc.quote(u.id, { amount: 10000, source: 'earnings' });
  assert.deepEqual([q.amountKobo, q.feeKobo, q.payoutKobo, q.payoutTimeText], [1000000, 0, 1000000, 'within 24 hours']);
  assert.deepEqual(q.destination, { bankName: 'Zenith Bank', maskedNumber: '******0001', accountName: 'ADA OKAFOR' });
  await assert.rejects(svc.quote(u.id, { amount: 4999, source: 'earnings' }), { message: 'The minimum withdrawal is ₦5,000.00.' });
  await assert.rejects(svc.quote(u.id, { amount: 200001, source: 'earnings' }), /most you can withdraw at once is ₦200,000\.00/);
  await assert.rejects(svc.quote(u.id, { amount: 100001, source: 'earnings' }), { message: 'You can withdraw up to ₦100,000.00 right now.' });
  await assert.rejects(svc.quote(u.id, { amount: 10.5, source: 'earnings' }), /whole naira/);
});

// ---- Request (§7) ---------------------------------------------------------------------------------------------
it('a request moves the money from Available to Frozen at once, snapshots the bank details, records everything and is idempotent', async () => {
  const admin = await makeUser({ role: 'admin' });
  const { u, a } = await ready();
  const key = crypto.randomUUID();
  const w = await ask(u, 10000, { key });
  assert.deepEqual([w.status, w.displayStatus, w.feeKobo, w.payoutKobo], ['requested', 'requested', 0, 1000000]);
  assert.match(w.reference, /^wd_[0-9a-f-]{36}$/);
  const again = await ask(u, 10000, { key });
  assert.equal(again.id, w.id);
  assert.equal(again.repeated, true);
  const wallet = await walletOf(u);
  assert.equal(wallet.earnings_balance, 10000000 - 1000000);
  assert.equal(wallet.reserved_balance, 1000000);
  assert.equal((await svc.status(u.id)).frozenKobo, 1000000);
  const r = await row(w.id);
  assert.deepEqual([r.provider, r.amount, r.fee, r.net_amount, r.withdrawal_account_id, r.bank_name, r.bank_code, r.account_name, r.account_last4],
    ['manual', 1000000, 0, 1000000, a.id, 'Zenith Bank', '057', 'ADA OKAFOR', '0001']);
  assert.deepEqual((await ledgerOf(w.id)).map((l) => [l.transaction_type, l.amount]), [['withdrawal_reserve', 1000000]]);
  const hist = (await db.query('SELECT from_status, to_status, source, changed_by FROM withdrawal_status_history WHERE withdrawal_id=$1', [w.id])).rows;
  assert.deepEqual(hist, [{ from_status: null, to_status: 'requested', source: 'api', changed_by: u.id }]);
  assert.equal((await notesOf(u.id, 'withdrawal_requested'))[0],
    "Withdrawal of ₦10,000.00 to Zenith Bank ******0001 requested. Withdrawals are paid within 24 hours. If this wasn't you, contact support now.");
  assert.equal((await notesOf(admin.id, 'withdrawal_to_pay')).length, 1, 'the owner is told');
  assert.ok(!fake.state.calls.some((c) => c.path.startsWith('/transfer')), 'nothing is sent to Paystack');
});

it('request checks: admin, paused, PIN, cooldown, account (review, 24h wait), amount, limits, one at a time, debts and balance', async () => {
  const admin = await makeUser({ role: 'admin', earnings: 10000000 });
  await assert.rejects(ask(admin, 10000), { code: 'ADMIN_NO_WITHDRAW' });
  const { u } = await ready();
  await assert.rejects(svc.request(u, { amount: 10000, source: 'earnings', pin: PIN }, 'not-a-uuid'), { code: 'IDEMPOTENCY_KEY' });
  process.env.PAYOUTS_ENABLED = 'false';
  try { await assert.rejects(ask(u, 10000), { code: 'WITHDRAWALS_PAUSED' }); } finally { process.env.PAYOUTS_ENABLED = 'true'; }
  await assert.rejects(ask(u, 10000, { pin: '1111' }), { code: 'PIN_WRONG', message: 'Incorrect PIN. You have 4 attempts left.' });
  await db.query(`UPDATE users SET withdrawals_blocked_until = now() + interval '1 hour' WHERE id=$1`, [u.id]);
  await assert.rejects(ask(u, 10000), { code: 'SECURITY_COOLDOWN' });
  await db.query('UPDATE users SET withdrawals_blocked_until = NULL WHERE id=$1', [u.id]);
  await assert.rejects(ask(u, 4000), { code: 'BELOW_MINIMUM' });
  await assert.rejects(ask(u, 200001), { code: 'ABOVE_MAXIMUM' });
  const first = await ask(u, 10000);
  await assert.rejects(ask(u, 10000), { code: 'WITHDRAWAL_IN_PROGRESS' });
  await finish(first.id);
  const settings = require('../src/config/settings');
  await settings.setSetting('daily_withdrawal_limit', 1500000, null);
  try {
    await assert.rejects(ask(u, 10000), { code: 'DAILY_LIMIT', message: 'You can withdraw up to ₦5,000.00 more today.' });
  } finally { await settings.setSetting('daily_withdrawal_limit', 20000000, null); }
  const noAccount = await makeUser({ earnings: 1000000 });
  await givePin(noAccount);
  await assert.rejects(ask(noAccount, 6000), { code: 'NO_PAYOUT_ACCOUNT' });
  const review = await makeUser({ earnings: 1000000 });
  await givePin(review);
  await account(review, { status: 'pending_review' });
  await assert.rejects(ask(review, 6000), { code: 'PAYOUT_ACCOUNT_NOT_VERIFIED' });
  const waiting = await makeUser({ earnings: 1000000 });
  await givePin(waiting);
  await account(waiting, { hold: true });
  await assert.rejects(ask(waiting, 6000), { code: 'ACCOUNT_COOLING_OFF' });
  // An older (Flutterwave-era) verified account works: no Paystack recipient is needed any more.
  const old = await makeUser({ earnings: 1000000 });
  await givePin(old);
  await db.query(`INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,account_last4,status,is_active,withdrawals_enabled_at)
                  VALUES ($1,'Old Bank','044','1234567890','ADA OKAFOR',true,'7890','verified',true, now() - interval '1 day')`, [old.id]);
  assert.equal((await ask(old, 6000)).status, 'requested');
  const poor = await makeUser({ earnings: 600000 });
  await givePin(poor);
  await account(poor);
  await assert.rejects(ask(poor, 7000), { code: 'INSUFFICIENT_FUNDS', message: 'You can withdraw up to ₦6,000.00 right now.' });
  await assert.rejects(ask(poor, 6000, { source: 'spending' }), { code: 'INSUFFICIENT_FUNDS' }, 'Spending is a separate balance');
});

it('two requests at the same moment (or a double click): only one succeeds and the balance never goes negative', async () => {
  const { u } = await ready();
  await db.query('UPDATE wallets SET earnings_balance=1500000 WHERE user_id=$1', [u.id]);
  const results = await Promise.allSettled([ask(u, 10000), ask(u, 10000), ask(u, 10000)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => ['WITHDRAWAL_IN_PROGRESS', 'INSUFFICIENT_FUNDS'].includes(r.reason.code)));
  const w = await walletOf(u);
  assert.equal(w.earnings_balance, 500000);
  assert.equal(w.reserved_balance, 1000000);
  const v = await ready();
  const key = crypto.randomUUID();
  const twice = await Promise.all([ask(v.u, 10000, { key }), ask(v.u, 10000, { key })]);
  assert.equal(twice[0].id, twice[1].id, 'a double click with one idempotency key is one request');
});

it('through the API: CSRF, sign-in and strict bodies (the browser can\'t send fees, balances or accounts)', async () => {
  const { u } = await ready();
  const key = crypto.randomUUID();
  assert.equal((await api(null, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { headers: { 'Idempotency-Key': key } })).status, 401);
  assert.equal((await api(u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { csrf: false, headers: { 'Idempotency-Key': key } })).status, 403);
  const t = await ready();
  for (const extra of [{ fee: 0 }, { payout: 1 }, { accountId: crypto.randomUUID() }, { userId: crypto.randomUUID() }]) {
    const res = await api(t.u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN, ...extra }, { headers: { 'Idempotency-Key': crypto.randomUUID() } });
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
  const ok = await api(u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { headers: { 'Idempotency-Key': key } });
  assert.equal(ok.status, 201);
  assert.ok(!ok.text.includes(PIN) && !ok.text.includes('1000000001'), 'no PIN or full number in the response');
  const repeat = await api(u, 'POST', '/api/wallet/withdrawals', { amount: 10000, source: 'earnings', pin: PIN }, { headers: { 'Idempotency-Key': key } });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.id, ok.body.id);
  const other = await makeUser();
  assert.deepEqual((await api(other, 'GET', '/api/wallet/withdrawals')).body, [], 'never another member\'s withdrawals');
  assert.equal((await api(u, 'GET', '/api/wallet/withdrawals')).body[0].destination, 'Zenith Bank ******0001');
  const st = await api(u, 'GET', '/api/wallet/withdraw/status');
  assert.deepEqual([st.body.blockReason, st.body.openWithdrawal.amountKobo], ['open_request', 1000000]);
});

// ---- Admin (§8) -----------------------------------------------------------------------------------------------
it('admin approve: needs the bank reference; Frozen goes down once; member told; a second approve does nothing', async () => {
  const adminA = await makeUser({ role: 'admin' });
  const { u } = await ready();
  const w = await ask(u, 10000);
  const url = `/api/admin/withdrawals/${w.id}/approve`;
  assert.equal((await api(u, 'POST', url, { bankReference: 'NIP-123456' })).status, 403, 'members can\'t');
  assert.equal((await api(adminA, 'POST', url, {})).status, 400, 'reference required');
  assert.equal((await api(adminA, 'POST', url, { bankReference: '  ' })).status, 400);
  const ok = await api(adminA, 'POST', url, { bankReference: 'NIP-123456', note: 'Paid from GTB' });
  assert.deepEqual(ok.body, { id: w.id, changed: true, status: 'completed' });
  const again = await api(adminA, 'POST', url, { bankReference: 'NIP-999' });
  assert.deepEqual(again.body, { id: w.id, changed: false }, 'a second click does nothing');
  const r = await row(w.id);
  assert.deepEqual([r.status, r.bank_reference, r.reviewed_by], ['completed', 'NIP-123456', adminA.id]);
  const wallet = await walletOf(u);
  assert.deepEqual([wallet.earnings_balance, wallet.reserved_balance], [9000000, 0]);
  assert.deepEqual((await ledgerOf(w.id)).map((l) => l.transaction_type), ['withdrawal_reserve', 'withdrawal_sent']);
  assert.equal((await notesOf(u.id, 'withdrawal_paid'))[0], '₦10,000.00 has been sent to your Zenith Bank account ******0001. Reference: NIP-123456.');
  assert.equal((await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='withdrawal.approved' AND entity_id=$2`, [adminA.id, w.id])).rowCount, 1);
  const hist = (await db.query('SELECT to_status, changed_by FROM withdrawal_status_history WHERE withdrawal_id=$1 ORDER BY id', [w.id])).rows;
  assert.deepEqual(hist.map((h) => h.to_status), ['requested', 'completed']);
  const mine = (await api(u, 'GET', '/api/wallet/withdrawals')).body[0];
  assert.deepEqual([mine.displayStatus, mine.bankReference], ['completed', 'NIP-123456']);
});

it('admin reject: a listed reason; the money goes back to Available exactly once; member told why', async () => {
  const adminA = await makeUser({ role: 'admin' });
  const { u } = await ready();
  const w = await ask(u, 10000);
  const url = `/api/admin/withdrawals/${w.id}/reject`;
  assert.equal((await api(adminA, 'POST', url, { reason: 'Because' })).status, 400, 'only listed reasons');
  assert.equal((await api(adminA, 'POST', url, { reason: 'Other' })).body.code, 'NOTE_REQUIRED');
  const results = await Promise.all([api(adminA, 'POST', url, { reason: 'Bank account issue' }), api(adminA, 'POST', url, { reason: 'Bank account issue' })]);
  assert.deepEqual(results.map((x) => x.body.changed).sort(), [false, true], 'two clicks at once: one decision');
  const wallet = await walletOf(u);
  assert.deepEqual([wallet.earnings_balance, wallet.reserved_balance], [10000000, 0]);
  assert.deepEqual((await ledgerOf(w.id)).map((l) => l.transaction_type), ['withdrawal_reserve', 'withdrawal_release']);
  assert.equal((await notesOf(u.id, 'withdrawal_rejected'))[0], "Your withdrawal of ₦10,000.00 wasn't paid: Bank account issue. Your money is back in your Earnings balance.");
  assert.equal((await api(adminA, 'POST', `/api/admin/withdrawals/${w.id}/approve`, { bankReference: 'NIP-1' })).body.changed, false, 'a rejected one can\'t be approved');
  assert.equal((await api(u, 'GET', '/api/wallet/withdrawals')).body[0].rejectReason, 'Bank account issue');
});

it('mark as failed (a payment the bank returned): only from completed; money back once; member told', async () => {
  const adminA = await makeUser({ role: 'admin' });
  const { u } = await ready();
  const w = await ask(u, 10000, { source: 'spending' });
  const fail = (body) => api(adminA, 'POST', `/api/admin/withdrawals/${w.id}/fail`, body);
  assert.equal((await fail({ reason: 'Bank returned it', reversalReference: 'REV-1' })).body.changed, false, 'not paid yet: nothing to fail');
  await api(adminA, 'POST', `/api/admin/withdrawals/${w.id}/approve`, { bankReference: 'NIP-777' });
  assert.equal((await walletOf(u)).available_balance, 1000000);
  assert.equal((await fail({ reason: 'Bank' })).status, 400, 'reason and reversal reference required');
  assert.equal((await fail({ reason: 'Bank returned it', reversalReference: 'REV-1' })).body.changed, true);
  assert.equal((await fail({ reason: 'Bank returned it', reversalReference: 'REV-1' })).body.changed, false);
  assert.equal((await walletOf(u)).available_balance, 2000000, 'back in Spending, once');
  assert.deepEqual((await ledgerOf(w.id)).map((l) => l.transaction_type), ['withdrawal_reserve', 'withdrawal_sent', 'withdrawal_failed_return']);
  assert.match((await notesOf(u.id, 'withdrawal_failed'))[0], /was returned by the bank\. Your money is back in your Spending balance\.$/);
});

it('admins never act on their own withdrawal; members can\'t reach admin actions or the CSV', async () => {
  const adminA = await makeUser({ role: 'admin' });
  const { u } = await ready();
  const w = await ask(u, 10000);
  await db.query('UPDATE users SET role=$2 WHERE id=$1', [u.id, 'admin']);
  const self = { ...u, role: 'admin' };
  assert.equal((await api(self, 'POST', `/api/admin/withdrawals/${w.id}/approve`, { bankReference: 'NIP-1' })).body.code, 'SELF_REVIEW');
  await db.query('UPDATE users SET role=$2 WHERE id=$1', [u.id, 'user']);
  const member = await makeUser();
  assert.equal((await api(member, 'GET', '/api/admin/withdrawals/export.csv')).status, 403);
  assert.equal((await api(null, 'GET', '/api/admin/withdrawals/export.csv')).status, 401);
  assert.equal((await api(adminA, 'POST', `/api/admin/withdrawals/${w.id}/approve`, { bankReference: 'NIP-1' }, { csrf: false })).status, 403, 'CSRF');
});

it('CSV export: every requested withdrawal with the FULL account number, spreadsheet-safe, audit-logged', async () => {
  const adminA = await makeUser({ role: 'admin' });
  const { u } = await ready();
  const w = await ask(u, 12345);
  const res = await api(adminA, 'GET', '/api/admin/withdrawals/export.csv');
  assert.equal(res.status, 200);
  const lines = res.text.trim().split('\r\n');
  assert.equal(lines[0], '"Reference","Name","Bank","Bank code","Account number","Amount (NGN)"');
  assert.ok(lines.includes(`"${w.reference}","ADA OKAFOR","Zenith Bank","057","1000000001","12345.00"`), 'full number for the bank upload');
  assert.equal((await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='withdrawal.export'`, [adminA.id])).rowCount, 1);
  const list = await svc.adminList('requested');
  assert.equal(list.find((x) => x.id === w.id).accountNumber, '1000000001');
  assert.match(list.find((x) => x.id === w.id).email, /^a\*\*\*@example\.com$/);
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
  await db.query(`UPDATE withdrawal_accounts SET withdrawals_enabled_at = now() - interval '1 minute' WHERE user_id=$1`, [u.id]);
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

it('the payout_account grant from adding a bank account also covers setting the first PIN (once)', async () => {
  const u = await makeUser();
  await api(u, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' });
  const grant = (await api(u, 'POST', '/api/settings/confirm', { purpose: 'payout_account', code: codes.pop().code })).newGrant;
  await db.withTransaction((c) => reauth.consume(c, u.id, 'payout_account', grant));   // used to save the account
  assert.equal((await api(u, 'POST', '/api/settings/pin', { pin: '2580', confirmPin: '2580' }, { grant })).status, 201);
});

test('Withdraw window: status tells it which steps to show; pages carry the window and the Settings PIN section', async (t) => {
  if (!available) return t.skip('no PostgreSQL server');
  // A brand-new member: no legal name, no account, no PIN; Google-only accounts confirm with a code.
  const fresh = await makeUser({ password: null });
  await db.query('UPDATE users SET legal_name=NULL WHERE id=$1', [fresh.id]);
  let s = (await api(fresh, 'GET', '/api/wallet/withdraw/status')).body;
  assert.equal(s.legalNameSet, false);
  assert.equal(s.confirmMethod, 'email_code');
  assert.equal(s.pinConfirmMethod, 'email_code', 'Google-only: a code for the PIN too');
  assert.equal(s.payoutAccount, null);
  assert.equal(s.rejectedAccount, null);
  assert.equal(s.hasPin, false);
  assert.equal(s.accountWaitHours, 24);

  // An account an admin turned down is reported (with its reason) while there is no active account.
  const turned = await makeUser();
  await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,account_last4,status,is_active,
            withdrawals_enabled_at,review_reason,reviewed_by,reviewed_at)
     VALUES ($1,'Zenith Bank','057','1000000009','SOMEONE ELSE',true,'0009','rejected',false,now(),'Account belongs to someone else',$1,now())`, [turned.id]);
  s = (await api(turned, 'GET', '/api/wallet/withdraw/status')).body;
  assert.equal(s.confirmMethod, 'email_code', 'adding a bank account always uses an emailed code');
  assert.equal(s.pinConfirmMethod, 'password', 'setting a first PIN uses the password');
  assert.equal(s.legalNameSet, true);
  assert.deepEqual(s.rejectedAccount, { bankName: 'Zenith Bank', maskedNumber: '******0009', reason: 'Account belongs to someone else' });

  // Pages: the window (no old dialog), its script after the shared flow helpers, no secrets in markup.
  const { u } = await ready();
  const wallet = (await api(u, 'GET', '/home/earnings', undefined, { csrf: false })).text;
  for (const part of ['Available balance', 'data-earn-tile="pending"', 'data-earn-tile="frozen"', 'data-earn-tile="deducted"', 'data-earn-tile="available"',
    'Recent withdrawals', 'href="/home/withdrawals"', 'Withdrawal method', 'data-withdraw-account-open', 'role="tooltip"']) assert.ok(wallet.includes(part), `wallet: ${part}`);
  assert.match(wallet, /<button class="button" type="button" data-withdraw-open disabled/, 'Withdraw starts disabled until the server says it can be used');
  assert.doesNotMatch(wallet, /\$\d/, 'naira only, never dollars');
  assert.equal((await api(u, 'GET', '/home/withdrawals', undefined, { csrf: false })).status, 200);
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

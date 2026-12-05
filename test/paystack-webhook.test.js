// The shared Paystack webhook route and the transfer approval URL (design/WITHDRAWALS.md Parts 6–7,
// W10; design/PAYSTACK_REFERENCE.md §7–8). Payloads are SIMULATED and signed here, exactly as Paystack
// signs them: Paystack-Signature `t=<unix>,v1=<whk_id>:<hex>` = HMAC-SHA512(signing secret, `t.rawBody`),
// with the deprecated x-paystack-signature as a logged fallback only when the new header is absent.
// Runs the real app against a THROWAWAY PostgreSQL database; Paystack's API is faked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
process.env.PAYMENT_PROVIDER = 'flutterwave';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_fake_for_tests';
process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET = `whsec_${crypto.randomBytes(24).toString('hex')}`;
delete process.env.PAYSTACK_DVA_PREFERRED_BANK;
const { Client } = require('pg');
const fake = require('./helpers/fakePaystack');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_pswebhook_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let bcrypt; let svc; let realFetch;
const PIN = '2580';

const now = () => Math.floor(Date.now() / 1000);
const hmac = (key, data) => crypto.createHmac('sha512', key).update(data).digest('hex');
function newHeader(raw, { secret = process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET, t = now(), extra = [] } = {}) {
  return [`t=${t}`, ...extra, `v1=whk_test01:${hmac(secret, `${t}.${raw}`)}`].join(',');
}
async function post(url, body, headers = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await realFetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: raw });
  return { status: res.status, text: await res.text() };
}
const hook = (event, opts = {}) => {
  const raw = JSON.stringify(event);
  return post('/api/webhooks/paystack', raw, { 'Paystack-Signature': newHeader(raw, opts) });
};
const eventRow = async (event, id) => (await db.query(`SELECT processing_status FROM webhook_events WHERE provider='paystack' AND provider_event_id=$1`, [`${event}:${id}`])).rows[0];
const uid = () => crypto.randomBytes(3).toString('hex');

async function member() {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,legal_name,role,email_verified) VALUES ($1,'Ada Okafor','Ada','Okafor','Ada Okafor','user',true) RETURNING id, role`,
    [`ada-${uid()}@example.com`]);
  await db.query('INSERT INTO wallets(user_id, earnings_balance) VALUES ($1, 10000000)', [u.id]);
  await db.query(`INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,account_last4,status,is_active,withdrawals_enabled_at,bank_provider,recipient_code)
                  VALUES ($1,'Zenith Bank','057','1000000001','ADA OKAFOR',true,'0001','verified',true, now() - interval '1 hour','paystack',$2)`, [u.id, `RCP_${uid()}`]);
  await db.query('INSERT INTO withdrawal_pins(user_id,pin_hash) VALUES ($1,$2)', [u.id, await bcrypt.hash(PIN, 4)]);
  return u;
}
async function sentWithdrawal() {
  const u = await member();
  process.env.PAYOUTS_ENABLED = 'true';
  try {
    const w = await svc.request(u, { amount: 10000, source: 'earnings', pin: PIN }, crypto.randomUUID());
    const t = fake.state.transfers[w.reference];
    return { u, w, t };
  } finally { process.env.PAYOUTS_ENABLED = 'false'; }
}
const statusOf = async (id) => (await db.query('SELECT status FROM wallet_withdrawals WHERE id=$1', [id])).rows[0].status;
const earningsOf = async (userId) => Number((await db.query('SELECT earnings_balance FROM wallets WHERE user_id=$1', [userId])).rows[0].earnings_balance);

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${TEST_DB}`); } catch (error) {
    available = false; console.warn(`[paystack-webhook] skipped: ${error.message}`); return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL); url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'http://localhost',
    PAYOUTS_ENABLED: 'false', RUN_JOBS: 'false',
    SUBSCRIPTION_CREDENTIALS_KEY: crypto.randomBytes(32).toString('base64'), SUBSCRIPTION_CREDENTIALS_KEY_VERSION: '1',
  });
  realFetch = global.fetch;
  fake.install(realFetch);
  bcrypt = require('bcryptjs');
  db = require('../src/config/database');
  pool = db.pool;
  svc = require('../src/services/withdrawalService');
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (realFetch) global.fetch = realFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`); } catch { /* none */ } finally { await admin.end().catch(() => {}); }
});
const it = (name, fn) => test(name, async (t) => { if (!available) return t.skip('PostgreSQL not available'); fake.reset(); await fn(); });

// ---- Signature (W10) ----------------------------------------------------------------------------------
it('the new Paystack-Signature is accepted; wrong, stale or missing signatures get 401 and change nothing', async () => {
  const ev = { event: 'charge.dispute.create', data: { id: 1001 } };
  assert.equal((await hook(ev)).status, 200);
  assert.equal((await eventRow('charge.dispute.create', '1001')).processing_status, 'processed');
  const other = { event: 'charge.dispute.create', data: { id: 1002 } };
  const raw = JSON.stringify(other);
  assert.equal((await post('/api/webhooks/paystack', raw, { 'Paystack-Signature': newHeader(raw, { secret: 'whsec_wrong' }) })).status, 401);
  assert.equal((await post('/api/webhooks/paystack', raw, { 'Paystack-Signature': newHeader(raw, { t: now() - 400 }) })).status, 401, 'older than 300 seconds');
  assert.equal((await post('/api/webhooks/paystack', raw, { 'Paystack-Signature': newHeader(raw, { t: now() + 400 }) })).status, 401, 'from the future');
  assert.equal((await post('/api/webhooks/paystack', raw)).status, 401, 'no signature at all');
  const tampered = newHeader(raw);
  assert.equal((await post('/api/webhooks/paystack', raw.replace('1002', '1003'), { 'Paystack-Signature': tampered })).status, 401, 'body changed after signing');
  assert.equal(await eventRow('charge.dispute.create', '1002'), undefined);
});

it('during a secret rotation, either of two v1 signatures may match', async () => {
  const raw = JSON.stringify({ event: 'charge.dispute.create', data: { id: 2001 } });
  const t = now();
  const header = `t=${t},v1=whk_old:${hmac('whsec_old_secret', `${t}.${raw}`)},v1=whk_new:${hmac(process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET, `${t}.${raw}`)}`;
  assert.equal((await post('/api/webhooks/paystack', raw, { 'Paystack-Signature': header })).status, 200);
});

it('the deprecated x-paystack-signature is used only when the new header is absent', async () => {
  const raw = JSON.stringify({ event: 'charge.dispute.create', data: { id: 3001 } });
  const legacy = hmac(process.env.PAYSTACK_SECRET_KEY, raw);
  const warnings = [];
  const warn = console.warn;
  console.warn = (m) => warnings.push(String(m));
  try {
    assert.equal((await post('/api/webhooks/paystack', raw, { 'X-Paystack-Signature': legacy })).status, 200, 'fallback while Paystack still signs the old way');
  } finally { console.warn = warn; }
  assert.ok(warnings.some((m) => /deprecated x-paystack-signature/.test(m)), 'the fallback is logged');
  const raw2 = JSON.stringify({ event: 'charge.dispute.create', data: { id: 3002 } });
  const bad = newHeader(raw2, { secret: 'whsec_wrong' });
  assert.equal((await post('/api/webhooks/paystack', raw2, { 'Paystack-Signature': bad, 'X-Paystack-Signature': hmac(process.env.PAYSTACK_SECRET_KEY, raw2) })).status, 401,
    'a bad new signature is never rescued by the old one');
});

// ---- Transfer events ---------------------------------------------------------------------------------------
it('transfer.success through the route: verified, paid once; a repeated delivery changes nothing', async () => {
  const { u, w, t } = await sentWithdrawal();
  t.status = 'success';
  const ev = { event: 'transfer.success', data: { id: 777001, reference: w.reference, amount: 997500, status: 'success' } };
  assert.equal((await hook(ev)).status, 200);
  assert.equal(await statusOf(w.id), 'successful');
  assert.equal((await hook(ev)).status, 200, 'duplicate delivery');
  assert.equal(await earningsOf(u.id), 10000000 - 1000000);
  assert.ok(fake.state.calls.some((c) => c.path === `/transfer/verify/${w.reference}`), 'the payload was re-verified, not trusted');
});

it('transfer.failed and transfer.reversed: money returned once, whatever order or repeats', async () => {
  const a = await sentWithdrawal();
  a.t.status = 'failed';
  await hook({ event: 'transfer.failed', data: { id: 778001, reference: a.w.reference, status: 'failed' } });
  await hook({ event: 'transfer.failed', data: { id: 778001, reference: a.w.reference, status: 'failed' } });
  a.t.status = 'reversed';
  await hook({ event: 'transfer.reversed', data: { id: 778001, reference: a.w.reference, status: 'reversed' } });
  assert.equal(await statusOf(a.w.id), 'failed');
  assert.equal(await earningsOf(a.u.id), 10000000);
  const b = await sentWithdrawal();
  b.t.status = 'success';
  await hook({ event: 'transfer.success', data: { id: 779001, reference: b.w.reference, status: 'success' } });
  b.t.status = 'reversed';
  await hook({ event: 'transfer.reversed', data: { id: 779001, reference: b.w.reference, status: 'reversed' } });
  await hook({ event: 'transfer.reversed', data: { id: 779001, reference: b.w.reference, status: 'reversed' } });
  assert.equal(await statusOf(b.w.id), 'reversed');
  assert.equal(await earningsOf(b.u.id), 10000000);
});

it('unknown references are recorded and ignored; an unclear verify returns non-200 so Paystack retries', async () => {
  const ev = { event: 'transfer.success', data: { id: 780001, reference: 'wd_00000000-0000-4000-8000-000000000000', status: 'success' } };
  assert.equal((await hook(ev)).status, 200);
  assert.equal((await eventRow('transfer.success', '780001')).processing_status, 'processed');
  const { w, t } = await sentWithdrawal();
  t.status = 'success';
  fake.state.verifyMode = 'uncertain';
  const retryable = { event: 'transfer.success', data: { id: 781001, reference: w.reference, status: 'success' } };
  assert.notEqual((await hook(retryable)).status, 200);
  assert.equal((await eventRow('transfer.success', '781001')).processing_status, 'failed');
  assert.equal(await statusOf(w.id), 'processing', 'nothing changed');
  fake.state.verifyMode = 'normal';
  assert.equal((await hook(retryable)).status, 200, 'the retry is processed');
  assert.equal(await statusOf(w.id), 'successful');
});

it('dedicated-account deposits still arrive on the same route with the new signature', async () => {
  const ev = { event: 'charge.success', data: { id: 782001, reference: `ref_${uid()}`, channel: 'dedicated_nuban', amount: 500000 } };
  assert.equal((await hook(ev)).status, 200);
  assert.equal((await eventRow('charge.success', '782001')).processing_status, 'processed');
  assert.ok(fake.state.calls.some((c) => c.path.startsWith('/transaction/verify/')), 'handed to the deposit code, which re-verifies');
});

// ---- Approval URL (W4) --------------------------------------------------------------------------------------
// Signed like webhooks (real test-mode requests carry Paystack-Signature).
const approve = (body, opts = {}) => {
  const raw = JSON.stringify(body);
  return post('/api/webhooks/paystack/transfer-approval', raw, opts.unsigned ? {} : { 'Paystack-Signature': newHeader(raw, opts) });
};
// The shape Paystack really sends (captured in test mode on 2026-12-05, details trimmed).
const approvalEvent = ({ reference, amount, recipient }, override = {}) => ({
  event: 'transferrequest.approval-required',
  data: {
    integration: 1552558, domain: 'test', user: null,
    details: { body: { source: 'balance', amount, currency: 'NGN', recipient, reference, reason: 'SplitRush withdrawal' }, query: {}, endpoint: '/transfer' },
    transfers: [{
      amount, currency: 'NGN', domain: 'test', id: 1064562553, reference, source: 'balance', status: 'received', transfer_code: 'TRF_u2ppbsv0lqk4lrvb',
      recipient: { id: 139725561, type: 'nuban', currency: 'NGN', name: 'ADA OKAFOR', recipientCode: recipient, active: true, details: { account_name: 'ADA OKAFOR', bank_code: '057', bank_name: 'Zenith Bank' } },
      ...override,
    }],
  },
});

it('approval URL (real event shape): 200 only for a signed request matching an in-flight withdrawal; 400 otherwise; recorded', async () => {
  const { w } = await sentWithdrawal();
  const { rows: [r] } = await db.query('SELECT net_amount, recipient_code FROM wallet_withdrawals WHERE id=$1', [w.id]);
  const mine = { reference: w.reference, amount: Number(r.net_amount), recipient: r.recipient_code };
  assert.equal((await approve(approvalEvent(mine))).status, 200);
  assert.equal((await db.query('SELECT approval_result FROM wallet_withdrawals WHERE id=$1', [w.id])).rows[0].approval_result, 'approved');
  // Signature: required, checked like the webhook (wrong secret, unsigned, stale all refused).
  assert.equal((await approve(approvalEvent(mine), { unsigned: true })).status, 400, 'unsigned');
  assert.equal((await approve(approvalEvent(mine), { secret: 'whsec_wrong' })).status, 400, 'wrong secret');
  assert.equal((await approve(approvalEvent(mine), { t: now() - 3600 })).status, 400, 'stale');
  // Content mismatches.
  assert.equal((await approve(approvalEvent(mine, { amount: mine.amount + 100 }))).status, 400, 'amount mismatch');
  assert.equal((await approve(approvalEvent(mine, { recipient: { recipientCode: 'RCP_attacker' } }))).status, 400, 'recipient mismatch');
  assert.equal((await approve(approvalEvent(mine, { recipient: { id: 139725561 } }))).status, 400, 'no recipient code at all');
  assert.equal((await approve(approvalEvent(mine, { currency: 'USD' }))).status, 400, 'currency');
  const swapped = approvalEvent(mine);
  swapped.data.details.body.recipient = 'RCP_attacker';
  assert.equal((await approve(swapped)).status, 400, 'the original request says something else');
  const two = approvalEvent(mine);
  two.data.transfers.push({ ...two.data.transfers[0], reference: 'wd_00000000-0000-4000-8000-000000000000' });
  assert.equal((await approve(two)).status, 400, 'every transfer in the request must be ours');
  assert.equal((await approve({ event: 'transferrequest.approval-required', data: { transfers: [] } })).status, 400, 'empty');
  assert.equal((await approve({})).status, 400);
  assert.equal((await db.query('SELECT approval_result FROM wallet_withdrawals WHERE id=$1', [w.id])).rows[0].approval_result, 'rejected');
  // A flat transfer body (as design/PAYSTACK_REFERENCE.md describes) is understood too.
  const flat = { reference: w.reference, amount: Number(r.net_amount), currency: 'NGN', recipient: r.recipient_code, source: 'balance' };
  assert.equal((await approve(flat)).status, 200, 'flat body');
  assert.equal((await approve({ ...flat, recipient: { recipient_code: r.recipient_code } })).status, 200, 'recipient as an object');
  assert.equal((await approve({ ...flat, reference: 'wd_00000000-0000-4000-8000-000000000000' })).status, 400, 'not ours');
  await db.query(`UPDATE wallet_withdrawals SET status='successful' WHERE id=$1`, [w.id]);
  assert.equal((await approve(approvalEvent(mine))).status, 400, 'a finished withdrawal is never approved again');
});

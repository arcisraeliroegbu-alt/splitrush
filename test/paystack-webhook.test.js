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
it('dedicated-account deposits still arrive on the same route with the new signature', async () => {
  const ev = { event: 'charge.success', data: { id: 782001, reference: `ref_${uid()}`, channel: 'dedicated_nuban', amount: 500000 } };
  assert.equal((await hook(ev)).status, 200);
  assert.equal((await eventRow('charge.success', '782001')).processing_status, 'processed');
  assert.ok(fake.state.calls.some((c) => c.path.startsWith('/transaction/verify/')), 'handed to the deposit code, which re-verifies');
});

// ---- Monitoring (design/MONITORING.md) -----------------------------------------------------------------
it('a failed webhook is stored as failed, reported without its payload, listed for review, and a duplicate does nothing', async () => {
  const monitoring = require('../src/monitoring');
  const review = require('../src/services/webhookReviewService');
  const summaryJob = require('../src/jobs/failedWebhookSummary');
  const reports = [];
  const oldSink = monitoring.setSink((kind, error, context) => reports.push({ kind, error, context }));
  const ref = `ref_${uid()}`;
  const ev = { event: 'charge.success', data: { id: 783001, reference: ref, channel: 'dedicated_nuban', amount: 500000, customer: { email: 'payer@example.com' } } };
  try {
    const faked = global.fetch;                                // Paystack's verify API is down
    global.fetch = (url, options) => (String(url).includes('/transaction/verify/') ? Promise.resolve(new Response('{}', { status: 502 })) : faked(url, options));
    try {
      assert.equal((await hook(ev)).status >= 500, true, 'non-2xx so Paystack retries');
    } finally { global.fetch = faked; }
    const row = (await db.query(`SELECT processing_status, last_error, attempts FROM webhook_events WHERE provider='paystack' AND provider_event_id=$1`, ['charge.success:783001'])).rows[0];
    assert.equal(row.processing_status, 'failed');
    assert.ok(row.last_error);
    const hit = reports.find((r) => r.context.area === 'webhook');
    assert.ok(hit, 'reported to monitoring');
    assert.equal(hit.context.provider, 'paystack');
    assert.equal(hit.context.event_type, 'charge.success');
    assert.ok(!JSON.stringify(hit.context).includes('payer@example.com'), 'no payload in the report');
    assert.equal(reports.filter((r) => r.context.area === 'http').length, 0, 'reported once, not again by the error handler');

    const listed = (await review.list(db)).find((r) => r.reference === ref);
    assert.ok(listed, 'listed for review with its reference');
    assert.equal(listed.provider, 'paystack');
    assert.equal(listed.payload, undefined, 'never the payload');
    await db.query("INSERT INTO users(email,full_name,first_name,last_name,role,email_verified) VALUES ($1,'Ops Admin','Ops','Admin','admin',true)", [`ops-${uid()}@example.com`]);
    assert.ok((await summaryJob.run()) >= 1, 'the daily summary counts it');
    const note = (await db.query(`SELECT message, data FROM notifications WHERE type='webhook_failures' ORDER BY created_at DESC LIMIT 1`)).rows[0];
    assert.ok(note, 'admins are told in the bell (and by the usual notification email)');
    assert.match(note.message, /paystack charge\.success/);
    assert.ok(!note.message.includes(ref) && !note.message.includes('payer@'), 'no references or customer data');
    assert.equal(note.data.webhookReview, true);
    assert.ok(reports.some((r) => r.kind === 'message' && r.context.op === 'daily_summary'));

    // Paystack retries once its API is back: processed this time.
    assert.equal((await hook(ev)).status, 200);
    const done = (await db.query(`SELECT processing_status, attempts, last_error FROM webhook_events WHERE provider='paystack' AND provider_event_id=$1`, ['charge.success:783001'])).rows[0];
    assert.equal(done.processing_status, 'processed');
    assert.equal(done.attempts, 2);
    assert.equal(done.last_error, null);
    assert.ok(!(await review.list(db)).some((r) => r.reference === ref), 'off the review list once processed');
    const verifies = fake.state.calls.filter((c) => c.path.startsWith('/transaction/verify/')).length;
    assert.equal((await hook(ev)).status, 200, 'a duplicate delivery is acknowledged');
    assert.equal(fake.state.calls.filter((c) => c.path.startsWith('/transaction/verify/')).length, verifies, '...and does nothing');
    assert.equal((await db.query(`SELECT attempts FROM webhook_events WHERE provider='paystack' AND provider_event_id=$1`, ['charge.success:783001'])).rows[0].attempts, 2);
  } finally { monitoring.setSink(oldSink); }
});

// ---- Approval URL (W4) --------------------------------------------------------------------------------------
it('withdrawals are paid by hand: transfer events are only recorded and change no money; the approval URL is gone', async () => {
  const { u, w } = await sentWithdrawal();
  const before = await earningsOf(u.id);
  const ev = { event: 'transfer.success', data: { id: 990001, reference: w.reference, amount: w.payoutKobo, currency: 'NGN', status: 'success' } };
  assert.equal((await hook(ev)).status, 200);
  assert.equal((await eventRow('transfer.success', '990001')).processing_status, 'processed');
  assert.equal(await statusOf(w.id), 'requested', "only the owner's approval completes a withdrawal");
  assert.equal(await earningsOf(u.id), before);
  assert.ok(!fake.state.calls.some((c) => c.path.startsWith('/transfer')), 'Paystack transfers are never called');
  const raw = JSON.stringify({ event: 'transferrequest.approval-required', data: { transfers: [] } });
  assert.ok([403, 404].includes((await post('/api/webhooks/paystack/transfer-approval', raw, { 'Paystack-Signature': newHeader(raw) })).status), 'no approval URL any more');
});

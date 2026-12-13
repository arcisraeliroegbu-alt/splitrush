// Monitoring (design/MONITORING.md): what is reported to Sentry and what is never sent, the /health
// database check, the job runner, and email failures. No database and no real Sentry: reports are
// captured with monitoring.setSink(), and the database is a stub.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const monitoring = require('../src/monitoring');
const { createHealthCheck } = require('../src/utils/healthCheck');

function capture() {
  const reports = [];
  const old = monitoring.setSink((kind, payload, context) => reports.push({ kind, payload, context }));
  monitoring.resetThrottle();
  return { reports, restore: () => monitoring.setSink(old) };
}
const quiet = { log() {}, error() {} };

// ---- What leaves the server ----------------------------------------------------------------------------
test('reports never carry bodies, cookies, headers, query strings, emails, codes or account numbers', () => {
  const { beforeSend, beforeBreadcrumb } = monitoring._private;
  const event = beforeSend({
    request: {
      method: 'POST', url: 'https://splitrush.ng/reset-password/3f9a1c0e7b2d4a5f8e6c1b0a9d8e7f6a5b4c3d2e?token=abc&email=a@b.co',
      data: '{"password":"hunter2"}', cookies: { token: 'jwt' }, headers: { authorization: 'Bearer x', cookie: 'token=jwt' },
      query_string: 'token=abc',
    },
    user: { id: 'u-1', email: 'ada@example.com', ip_address: '1.2.3.4' },
    message: 'Code 482913 sent to ada@example.com',
    exception: { values: [{ type: 'Error', value: 'Account 0123456789 for ada@example.com failed' }] },
    extra: { password: 'x', secretKey: 'sk_live_x', note: 'phone 08031234567', amount: 5000 },
    breadcrumbs: [
      { category: 'console', message: 'Your code is 123456' },
      { category: 'http', data: { url: 'https://api.paystack.co/transaction?customer=123&from=x', 'http.query': 'customer=123' } },
    ],
  });
  const text = JSON.stringify(event);
  for (const secret of ['hunter2', 'jwt', 'Bearer', 'token=abc', 'ada@example.com', 'a@b.co', '1.2.3.4', '482913', '0123456789',
    '08031234567', 'sk_live_x', '3f9a1c0e7b2d4a5f8e6c1b0a9d8e7f6a5b4c3d2e', 'customer=123', 'Your code']) {
    assert.ok(!text.includes(secret), `leaked: ${secret}`);
  }
  assert.deepEqual(event.request, { method: 'POST', url: 'https://splitrush.ng/reset-password/:token' });
  assert.deepEqual(event.user, { id: 'u-1' });
  assert.equal(event.extra.amount, 5000);
  assert.equal(event.breadcrumbs.length, 1, 'console lines are dropped');
  assert.equal(beforeBreadcrumb({ category: 'console', message: 'x' }), null);
  assert.equal(monitoring._private.scrubUrl('/api/memberships/0b6f2c1e-8f3a-4d2b-9c1e-2a3b4c5d6e7f/credentials?x=1'),
    '/api/memberships/0b6f2c1e-8f3a-4d2b-9c1e-2a3b4c5d6e7f/credentials', 'ids stay, queries go');
});

test('an error is reported once even when rethrown, and a throttle key limits repeats', () => {
  const { reports, restore } = capture();
  try {
    const e = new Error('boom');
    assert.equal(monitoring.captureError(e, { area: 'webhook' }), true);
    assert.equal(monitoring.captureError(e, { area: 'http' }), false, 'the error handler does not report it again');
    for (let i = 0; i < 5; i += 1) monitoring.captureError(new Error('again'), { area: 'job' }, { key: 'job:x', ms: 60000 });
    assert.equal(reports.length, 2);
  } finally { restore(); }
});

test('without SENTRY_DSN monitoring stays off and reporting is harmless', () => {
  assert.equal(monitoring.isEnabled(), false);
  const old = process.env.SENTRY_DSN;
  delete process.env.SENTRY_DSN;
  try { assert.equal(monitoring.init(), false); } finally { if (old !== undefined) process.env.SENTRY_DSN = old; }
  assert.doesNotThrow(() => monitoring.captureMessage('nothing configured'));
});

// ---- /health -------------------------------------------------------------------------------------------
test('health: ok when SELECT 1 answers; unavailable when it fails; nothing internal is exposed', async () => {
  const ok = createHealthCheck({ query: async (sql) => { assert.equal(sql, 'SELECT 1'); return { rows: [{ '?column?': 1 }] }; }, log: quiet });
  assert.deepEqual(await ok(), { ok: true, database: 'ok' });
  const down = createHealthCheck({ query: async () => { throw new Error('connect ECONNREFUSED postgres://user:pw@db:5432/x'); }, log: quiet });
  const r = await down();
  assert.deepEqual(r, { ok: false, database: 'unavailable' });
  assert.ok(!JSON.stringify(r).includes('pw@'));
});

test('health: a database that does not answer in time is reported as timeout, and no checks pile up', async () => {
  let calls = 0;
  let release;
  const hang = () => { calls += 1; return new Promise((resolve) => { release = resolve; }); };
  let t = 0;
  const check = createHealthCheck({ query: hang, timeoutMs: 30, cacheMs: 10, now: () => t, log: quiet });
  assert.deepEqual(await check(), { ok: false, database: 'timeout' });
  t += 100;                                     // cache expired, earlier query still stuck
  assert.deepEqual(await check(), { ok: false, database: 'timeout' });
  assert.equal(calls, 1, 'no second query while the first is stuck');
  release();
  await new Promise((r) => setImmediate(r));
  t += 100;
  const fresh = createHealthCheck({ query: async () => ({}), log: quiet });
  assert.deepEqual(await fresh(), { ok: true, database: 'ok' });
});

test('health: results are cached briefly and simultaneous checks share one query', async () => {
  let calls = 0;
  let t = 0;
  const check = createHealthCheck({ query: async () => { calls += 1; return {}; }, cacheMs: 5000, now: () => t, log: quiet });
  await Promise.all([check(), check(), check()]);
  await check();
  assert.equal(calls, 1);
  t += 6000;
  await check();
  assert.equal(calls, 2);
});

test('GET /health answers 200 with the database up and 503 when it is down', async () => {
  const db = require('../src/config/database');
  const realQuery = db.query;
  let up = true;
  db.query = async (sql) => { if (sql !== 'SELECT 1') return realQuery(sql); if (!up) throw new Error('down'); return { rows: [] }; };
  const app = require('../src/app');
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}/health`;
  const errorLog = console.error;
  console.error = () => {};
  try {
    let res = await fetch(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok', database: 'ok' });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    up = false;
    await new Promise((r) => setTimeout(r, 5100));             // past the 5-second cache
    res = await fetch(url);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { status: 'error', database: 'unavailable' });
  } finally {
    console.error = errorLog;
    db.query = realQuery;
    await new Promise((r) => server.close(r));
    await db.pool.end().catch(() => {});
  }
});

// ---- Express errors ------------------------------------------------------------------------------------
test('the error handler reports unexpected errors with the route pattern, never expected ones', () => {
  const { errorHandler } = require('../src/middleware/errorHandler');
  const { AppError } = require('../src/utils/errors');
  const { reports, restore } = capture();
  const res = () => { const r = { code: 0, body: null, headers: {} }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.set = () => r; return r; };
  const errorLog = console.error;
  console.error = () => {};
  try {
    const req = { method: 'POST', baseUrl: '/api/wallet', route: { path: '/withdrawals' }, user: { id: 'user-1' } };
    const unexpected = res();
    errorHandler(new Error('db exploded'), req, unexpected, () => {});
    assert.equal(unexpected.code, 500);
    assert.deepEqual(unexpected.body, { error: 'Internal server error', code: 'INTERNAL' }, 'no stack trace to the client');
    const expected = res();
    errorHandler(new AppError(422, 'Too small'), req, expected, () => {});
    assert.equal(expected.code, 422);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0].context, { area: 'http', method: 'POST', route: '/api/wallet/withdrawals', user_id: 'user-1' });
  } finally { console.error = errorLog; restore(); }
});

// ---- Background jobs -----------------------------------------------------------------------------------
function fakePool({ locked = false } = {}) {
  return { connect: async () => ({ query: async (sql) => ({ rows: [{ ok: !locked }] }), release() {} }) };
}

test('a failing job is logged and reported with its name, once an hour while it keeps failing; others still run', async () => {
  const { runExclusive } = require('../src/jobs');
  const { reports, restore } = capture();
  const errors = [];
  const log = { log() {}, error: (...a) => errors.push(a.join(' ')) };
  try {
    const failing = async () => { throw new Error('release query failed'); };
    assert.equal(await runExclusive('testJobA', failing, { pool: fakePool(), log }), 'failed');
    assert.equal(await runExclusive('testJobA', failing, { pool: fakePool(), log }), 'failed');
    assert.equal(await runExclusive('testJobB', async () => 3, { pool: fakePool(), log }), 'ok', 'another job is unaffected');
    assert.equal(reports.length, 1, 'one report per hour for the same job');
    assert.deepEqual(reports[0].context, { area: 'job', job: 'testJobA', consecutive_failures: 1 });
    assert.equal(errors.length, 2, 'every failure is logged');
    assert.match(errors[1], /testJobA\] failed \(2 in a row\)/);
    const lines = [];
    assert.equal(await runExclusive('testJobA', async () => 0, { pool: fakePool(), log: { log: (m) => lines.push(m), error() {} } }), 'ok');
    assert.ok(lines.some((m) => /recovered after 2 failed run/.test(m)));
  } finally { restore(); }
});

test('a job never overlaps itself: busy in this process, locked by another instance', async () => {
  const { runExclusive } = require('../src/jobs');
  let finish;
  let runs = 0;
  const slow = () => { runs += 1; return new Promise((r) => { finish = r; }); };
  const first = runExclusive('testSlow', slow, { pool: fakePool(), log: quiet });
  await new Promise((r) => setImmediate(r));
  assert.equal(await runExclusive('testSlow', slow, { pool: fakePool(), log: quiet }), 'busy');
  finish();
  assert.equal(await first, 'ok');
  assert.equal(runs, 1);
  assert.equal(await runExclusive('testOther', slow, { pool: fakePool({ locked: true }), log: quiet }), 'locked');
  assert.equal(runs, 1);
});

test('the daily failed-webhook summary is scheduled for 8:00 Lagos time', () => {
  const { jobs } = require('../src/jobs');
  const entry = jobs.find(([name]) => name === 'failedWebhookSummary');
  assert.ok(entry);
  assert.equal(entry[1], '0 8 * * *');
  assert.deepEqual(entry[3], { timezone: 'Africa/Lagos' });
  const { message } = require('../src/jobs/failedWebhookSummary');
  const text = message({ total: 3, lastDay: 1, groups: [{ provider: 'paystack', event_type: 'charge.success<script>', count: 2, processing_status: 'failed' }, { provider: 'flutterwave', event_type: 'charge.completed', count: 1, processing_status: 'received' }] });
  assert.match(text, /^3 payment webhook events .*: 2 paystack charge\.successscript, 1 flutterwave charge\.completed \(stuck\)\./);
});

// ---- Email ---------------------------------------------------------------------------------------------
test('email delivery failures are reported without the recipient; a provider outage is one report per 15 minutes', async () => {
  const saved = { key: process.env.RESEND_API_KEY, from: process.env.EMAIL_FROM };
  process.env.RESEND_API_KEY = 're_test_fake';
  process.env.EMAIL_FROM = 'SplitRush <hello@splitrush.example>';
  const { Resend } = require('resend');
  const Emails = Object.getPrototypeOf(new Resend('re_test_fake').emails);
  const realSend = Emails.send;
  const email = require('../src/services/emailService');
  const { reports, restore } = capture();
  try {
    Emails.send = async () => ({ data: null, error: { name: 'application_error', message: 'Service down for ada@example.com' } });
    await assert.rejects(email.sendNotification('ada@example.com', 'Ada', 'Hello', 'https://x/home'), /Resend email delivery failed/);
    await assert.rejects(email.sendNotification('ada@example.com', 'Ada', 'Hello', 'https://x/home'));
    Emails.send = async () => { throw new Error('ECONNRESET'); };
    await assert.rejects(email.sendNotification('ada@example.com', 'Ada', 'Hello', 'https://x/home'), /ECONNRESET/);
    assert.equal(reports.length, 2, 'one per kind of failure within 15 minutes');
    assert.deepEqual(reports[0].context, { area: 'email', op: 'send', email_error: 'application_error' });
    assert.deepEqual(reports[1].context, { area: 'email', op: 'send', email_error: 'request_failed' });
    assert.ok(!JSON.stringify(reports.map((r) => r.context)).includes('ada@'), 'no recipient in the report context');
    assert.ok(!monitoring._private.beforeSend({ exception: { values: [{ value: reports[0].payload.message }] } }).exception.values[0].value.includes('ada@'),
      'an address inside the provider message is masked before sending');
  } finally {
    Emails.send = realSend;
    restore();
    process.env.RESEND_API_KEY = saved.key; process.env.EMAIL_FROM = saved.from;
    if (saved.key === undefined) delete process.env.RESEND_API_KEY;
    if (saved.from === undefined) delete process.env.EMAIL_FROM;
  }
});

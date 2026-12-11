// End-to-end tests for two sign-in fixes, run against the real Express app and a THROWAWAY
// PostgreSQL database built from db/schema.sql (dropped afterwards). Skipped when no PostgreSQL
// server is reachable.
//   1. Google sign-in on an account whose email was never verified removes the unproven password
//      and signs out every existing session (stops "sign up first with someone else's email").
//   2. Sessions use SameSite=Lax, and signed-in PAGES send a signed-out visitor to the login screen
//      (returning them to the page afterwards) instead of showing a JSON error.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
// Tests never use the developer's real Paystack settings from .env (no real Paystack calls).
process.env.PAYMENT_PROVIDER = 'flutterwave';
delete process.env.PAYSTACK_SECRET_KEY;
delete process.env.PAYSTACK_DVA_PREFERRED_BANK;
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_auth_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let google; let jwt;

const randomIp = () => `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`;
async function call(method, url, { body, cookie, ip } = {}) {
  const csrf = crypto.randomBytes(24).toString('hex');
  const response = await fetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'X-Forwarded-For': ip || randomIp(),
      Cookie: [`csrf_token=${csrf}`, cookie].filter(Boolean).join('; '),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, headers: response.headers, body: json, text };
}
const sessionCookie = (res) => {
  const raw = (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')]).find((c) => c && c.startsWith('token='));
  return raw ? { pair: raw.split(';')[0], raw } : null;
};
const uid = () => crypto.randomBytes(3).toString('hex');
async function register(email, password) {
  const res = await call('POST', '/api/auth/register', { body: {
    firstName: 'Ada', lastName: 'Obi', username: `user_${uid()}`, email, password,
    phone: `+23480${String(crypto.randomInt(10000000, 99999999))}`, acceptTerms: true,
  } });
  assert.equal(res.status, 201, res.text);
  return { id: res.body.id, cookie: sessionCookie(res) };
}
const login = (email, password, ip) => call('POST', '/api/auth/login', { body: { email, password }, ip });

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[auth-integration] skipped: ${error.message}`);
    return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'http://localhost', RUN_JOBS: 'false',
  });
  delete process.env.RESEND_API_KEY;               // no real emails from tests
  jwt = require('jsonwebtoken');
  db = require('../src/config/database');
  pool = db.pool;
  google = require('../src/services/googleAuthService');
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } catch { /* nothing to clean */ } finally { await admin.end().catch(() => {}); }
});

// ---- Bug 1 -------------------------------------------------------------------------------------------
test('someone who signed up first with another person\'s email loses access when the real owner uses Google', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const email = `victim-${uid()}@gmail.com`;
  // The attacker signs up with the victim's email (never verified) and keeps a session open.
  const attacker = await register(email, 'attacker-password-1');
  assert.equal((await call('GET', '/api/auth/me', { cookie: attacker.cookie.pair })).status, 200);
  // The real owner signs in with Google (which proves they own the email).
  const owner = await google.findOrCreateGoogleUser({ subject: `google-${uid()}`, email, firstName: 'Real', lastName: 'Owner' });
  assert.equal(owner.id, attacker.id, 'the same account (no duplicate)');
  // The attacker's password and open session no longer work.
  assert.equal((await login(email, 'attacker-password-1')).status, 401, 'the unproven password was removed');
  assert.equal((await call('GET', '/api/auth/me', { cookie: attacker.cookie.pair })).status, 401, 'existing sessions were signed out');
  // The owner's new Google session works (it carries the new token version).
  const ownerToken = jwt.sign({ sub: owner.id, tokenVersion: owner.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256' });
  const me = await call('GET', '/api/auth/me', { cookie: `token=${ownerToken}` });
  assert.equal(me.status, 200);
  assert.equal(me.body.email_verified, true);
  const row = (await db.query('SELECT password_hash, email_verified FROM users WHERE id=$1', [owner.id])).rows[0];
  assert.deepEqual(row, { password_hash: null, email_verified: true });
  const audit = (await db.query(`SELECT count(*)::int n FROM audit_logs WHERE action='auth.google_claimed_unverified_account' AND user_id=$1`, [owner.id])).rows[0].n;
  assert.equal(audit, 1);
  // The owner can add their own password later with "Forgot password" (account stays usable).
  assert.match((await login(email, 'anything-at-all')).body.error, /uses Google sign-in/);
});

test('an account whose email was already verified keeps its password and sessions when Google is linked', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const email = `owner-${uid()}@gmail.com`;
  const account = await register(email, 'my-own-password-1');
  await db.query('UPDATE users SET email_verified=true WHERE id=$1', [account.id]);
  const linked = await google.findOrCreateGoogleUser({ subject: `google-${uid()}`, email, firstName: 'Ada' });
  assert.equal(linked.id, account.id);
  assert.equal((await login(email, 'my-own-password-1')).status, 200, 'password still works');
  assert.equal((await call('GET', '/api/auth/me', { cookie: account.cookie.pair })).status, 200, 'existing session still works');
  // Signing in with Google again (already linked) changes nothing.
  await google.findOrCreateGoogleUser({ subject: (await db.query(`SELECT provider_user_id FROM oauth_accounts WHERE user_id=$1`, [account.id])).rows[0].provider_user_id, email });
  assert.equal((await login(email, 'my-own-password-1')).status, 200);
});

// ---- Bug 2 -------------------------------------------------------------------------------------------
test('sign-up and login set a SameSite=Lax session cookie (so email links arrive signed in)', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const email = `lax-${uid()}@example.com`;
  const account = await register(email, 'lax-password-123');
  assert.match(account.cookie.raw, /SameSite=Lax/i);
  assert.match(account.cookie.raw, /HttpOnly/i);
  const res = await login(email, 'lax-password-123');
  assert.equal(res.status, 200);
  assert.match(sessionCookie(res).raw, /SameSite=Lax/i);
});

test('signed-in pages send a signed-out visitor to login and back; the API still answers with JSON', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const cases = [
    ['/home', '/?auth=login&next=%2Fhome'],
    ['/home/subs', '/?auth=login&next=%2Fhome%2Fsubs'],
    ['/home/subs?tab=renewal', '/?auth=login&next=%2Fhome%2Fsubs%3Ftab%3Drenewal'],
    [`/home/subs/${crypto.randomUUID()}`, null],
    ['/home/earnings', '/?auth=login&next=%2Fhome%2Fearnings'],
    ['/payments/return?tx_ref=abc', '/?auth=login'],
    ['/admin/settings', '/?auth=login&next=%2Fadmin%2Fsettings'],
  ];
  for (const [url, expected] of cases) {
    const res = await call('GET', url);
    assert.equal(res.status, 302, url);
    const location = res.headers.get('location');
    if (expected) assert.equal(location, expected, url);
    else assert.equal(location, `/?auth=login&next=${encodeURIComponent(url)}`, url);
  }
  // An expired or revoked session gets the same treatment.
  const expired = jwt.sign({ sub: crypto.randomUUID(), tokenVersion: 0 }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: -10 });
  assert.equal((await call('GET', '/home/subs', { cookie: `token=${expired}` })).status, 302);
  // The JSON API is unchanged.
  const api = await call('GET', '/api/memberships');
  assert.equal(api.status, 401);
  assert.equal(api.body.error, 'Authentication required');
  // A signed-in visitor whose email isn't verified yet is sent to verify it first (and back afterwards);
  // the API refuses with EMAIL_NOT_VERIFIED, except the /api/auth routes.
  const email = `pages-${uid()}@example.com`;
  const account = await register(email, 'pages-password-1');
  const gated = await call('GET', '/home/subs', { cookie: account.cookie.pair });
  assert.equal(gated.status, 302);
  assert.equal(gated.headers.get('location'), '/home/verify-email?next=%2Fhome%2Fsubs');
  assert.equal((await call('GET', '/home/verify-email', { cookie: account.cookie.pair })).status, 200);
  const blocked = await call('GET', '/api/memberships', { cookie: account.cookie.pair });
  assert.deepEqual([blocked.status, blocked.body.code], [403, 'EMAIL_NOT_VERIFIED']);
  assert.equal((await call('GET', '/api/auth/me', { cookie: account.cookie.pair })).status, 200);
  // Once verified, the page opens.
  await db.query('UPDATE users SET email_verified = true WHERE lower(email) = lower($1)', [email]);
  assert.equal((await call('GET', '/home/subs', { cookie: account.cookie.pair })).status, 200);
});

test('the return address can only be a SplitRush signed-in page', () => {
  const { isSafeReturnPath, loginUrlFor } = require('../src/utils/returnPath');
  for (const ok of ['/home', '/home/', '/home/subs/1f0e-ab', '/home/subs?tab=renewal', '/admin/cases/abc']) assert.ok(isSafeReturnPath(ok), ok);
  for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '/homeevil', '/home/../x', '/home/x?y=<script>',
    '/home/x?next=https://evil.example', 'javascript:alert(1)', '/api/wallet', '/', '', null, `/home/${'a'.repeat(400)}`]) {
    assert.ok(!isSafeReturnPath(bad), String(bad));
  }
  assert.equal(loginUrlFor('//evil.example'), '/?auth=login');
});

test('Google sign-in returns to the page that needed a login, never to an unsafe address', () => {
  const authController = require('../src/controllers/authController');
  const { passport } = require('../src/config/passport');
  const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const original = passport.authenticate;
  Object.assign(process.env, { GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', GOOGLE_CALLBACK_URL: 'http://localhost:3000/api/auth/google/callback' });
  passport.authenticate = (_name, _options, callback) => () => callback(null, { id: 'user-id', role: 'user', token_version: 0 });
  const run = (googleNext) => {
    let destination;
    authController.googleCallback(
      { query: {}, session: { googleAuthMode: 'login', googleNext, destroy: (cb) => cb(null) } },
      { cookie: () => {}, clearCookie: () => {}, redirect: (p) => { destination = p; } },
      (error) => { if (error) throw error; },
    );
    return destination;
  };
  try {
    assert.equal(run('/home/subs/abc'), '/home/subs/abc');
    assert.equal(run('https://evil.example'), '/home');
    assert.equal(run('//evil.example'), '/home');
    assert.equal(run(undefined), '/home');
  } finally {
    passport.authenticate = original;
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

// ---- Sign-in throttling (security audit H3) -----------------------------------------------------------
test('guessing one account\'s password from many IPs is slowed down, then a reset or the right password clears it', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const throttle = require('../src/services/loginThrottle');
  const email = `guessed-${uid()}@example.com`;
  await register(email, 'the-real-password-1');
  const free = throttle.RULES.account.free;
  for (let i = 0; i < free; i += 1) assert.equal((await login(email, `guess-${i}`)).status, 401, `free attempt ${i + 1}`);
  assert.equal((await login(email, 'guess-over')).status, 401, 'the first attempt over the limit is still checked; the NEXT one waits');
  const waiting = await login(email, 'the-real-password-1');                   // a new IP and even the right password
  assert.equal(waiting.status, 429);
  assert.equal(waiting.body.code, 'LOGIN_THROTTLED');
  assert.ok(Number(waiting.headers.get('retry-after')) >= 1, 'Retry-After header');
  // The same answer for an account that doesn't exist (no enumeration).
  const ghost = `ghost-${uid()}@example.com`;
  for (let i = 0; i <= free; i += 1) await login(ghost, `guess-${i}`);
  const ghostWait = await login(ghost, 'x');
  assert.deepEqual([ghostWait.status, ghostWait.body.error], [429, waiting.body.error]);
  // Attempts fired all at once get no extra guesses: exactly free + 1 are checked, the rest wait.
  const rushed = `rushed-${uid()}@example.com`;
  const burst = await Promise.all(Array.from({ length: free + 6 }, (_, i) => login(rushed, `burst-${i}`)));
  const checked = burst.filter((r) => r.status === 401).length;
  assert.deepEqual([checked, burst.length - checked], [free + 1, 5], burst.map((r) => r.status).join());
  // After the wait the right password works and clears the counter.
  await db.query(`UPDATE login_throttle SET blocked_until = now() - interval '1 second' WHERE key=$1`, [throttle.accountKey(email)]);
  assert.equal((await login(email, 'the-real-password-1')).status, 200);
  assert.equal((await db.query('SELECT 1 FROM login_throttle WHERE key=$1', [throttle.accountKey(email)])).rowCount, 0);
  // A password reset also clears it, so the owner isn't kept out by someone else's guessing.
  for (let i = 0; i <= free; i += 1) await login(email, `again-${i}`);
  assert.equal((await login(email, 'the-real-password-1')).status, 429);
  const resetToken = crypto.randomBytes(32).toString('hex');
  const { rows: [owner] } = await db.query('SELECT id FROM users WHERE email=$1', [email]);
  await db.query(`INSERT INTO password_reset_tokens(token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '30 minutes')`,
    [crypto.createHash('sha256').update(resetToken).digest('hex'), owner.id]);
  assert.equal((await call('POST', '/api/auth/password-reset/complete', { body: { token: resetToken, password: 'a fresh new password' } })).status, 200);
  assert.equal((await login(email, 'a fresh new password')).status, 200, 'signed in straight after the reset');
  // Stored by hash only: the email never appears in the table.
  assert.equal((await db.query('SELECT 1 FROM login_throttle WHERE key LIKE $1', [`%${email}%`])).rowCount, 0);
});

test('one IP trying many different accounts is slowed down; other IPs are unaffected', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const { RULES } = require('../src/services/loginThrottle');
  const ip = '203.0.113.77';
  const statuses = [];
  for (let start = 0; start < RULES.ip.free + 1; start += 10) {
    const batch = Array.from({ length: Math.min(10, RULES.ip.free + 1 - start) }, (_, i) => login(`stuffed-${start + i}-${uid()}@example.com`, 'leaked-password', ip));
    statuses.push(...(await Promise.all(batch)).map((r) => r.status));
  }
  assert.ok(statuses.every((code) => code === 401), 'the free attempts are checked normally');
  const blocked = await login(`next-${uid()}@example.com`, 'leaked-password', ip);
  assert.equal(blocked.status, 429, 'the source now waits');
  assert.equal((await login(`other-${uid()}@example.com`, 'leaked-password', '198.51.100.9')).status, 401, 'another IP is not affected');
  // IPv6 addresses count per /64 (one user often has the whole block).
  const { ipKey } = require('../src/services/loginThrottle');
  assert.equal(ipKey('2001:db8:1:2:aaaa::1'), ipKey('2001:0db8:0001:0002:ffff:1:2:3'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
  assert.equal(ipKey('::ffff:203.0.113.77'), ipKey('203.0.113.77'));
});

// ---- Sessions, password rules, limits and errors (security audit M1, M3, F2, F4, L1) -----------------
test('logging out ends that session on the server; a copy of the cookie stops working, other devices keep theirs', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const email = `leaver-${uid()}@example.com`;
  const account = await register(email, 'leaving-the-cafe-now');
  await db.query('UPDATE users SET email_verified=true WHERE id=$1', [account.id]);
  const phone = (await login(email, 'leaving-the-cafe-now')).headers.getSetCookie().find((c) => c.startsWith('token=')).split(';')[0];
  const copied = account.cookie.pair;                                      // e.g. a cookie copied off a shared computer
  assert.equal((await call('GET', '/api/wallet', { cookie: copied })).status, 200);
  const out = await call('POST', '/api/auth/logout', { cookie: copied, body: {} });
  assert.equal(out.status, 200);
  assert.equal((await call('GET', '/api/auth/me', { cookie: copied })).status, 401, 'the API refuses the copy');
  assert.equal((await call('GET', '/api/wallet', { cookie: copied })).status, 401);
  const page = await call('GET', '/home', { cookie: copied });
  assert.equal(page.status, 302, 'pages send it to sign in');
  assert.match(page.headers.get('location'), /auth=login/);
  assert.equal((await call('GET', '/api/auth/me', { cookie: phone })).status, 200, 'the other device is still signed in');
  assert.equal((await call('POST', '/api/auth/logout', { cookie: copied, body: {} })).status, 200, 'logging out twice is harmless');
  const { rows: [row] } = await db.query('SELECT user_id, expires_at > now() AS future FROM revoked_sessions WHERE user_id=$1', [account.id]);
  assert.deepEqual([row.user_id, row.future], [account.id, true]);
  // A made-up session id is refused rather than causing an error.
  const odd = jwt.sign({ sub: account.id, tokenVersion: 0, sid: 'not-a-uuid' }, process.env.JWT_SECRET, { algorithm: 'HS256' });
  assert.equal((await call('GET', '/api/auth/me', { cookie: `token=${odd}` })).status, 401);
  const badSub = jwt.sign({ sub: 'x', tokenVersion: 0 }, process.env.JWT_SECRET, { algorithm: 'HS256' });
  assert.equal((await call('GET', '/api/auth/me', { cookie: `token=${badSub}` })).status, 401);
});

test('new passwords must be hard to guess and not built from the member\'s own details', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const base = { firstName: 'Ada', lastName: 'Obi', acceptTerms: true };
  for (const password of ['password12', 'Password2024!', 'P@ssw0rd123', '1234567890', 'qwertyuiop', 'aaaaaaaaaa', '          ', 'iloveyou123', 'Nigeria@2024']) {
    const res = await call('POST', '/api/auth/register', { body: { ...base, username: `pw_${uid()}`, email: `pw-${uid()}@example.com`, password,
      phone: `+23480${String(crypto.randomInt(10000000, 99999999))}` } });
    assert.equal(res.status, 400, password);
    assert.match(res.body.details.fieldErrors.password[0], /too easy to guess/, password);
  }
  const phone = `+23480${String(crypto.randomInt(10000000, 99999999))}`;
  const own = await call('POST', '/api/auth/register', { body: { ...base, username: `own_${uid()}`, email: `own-${uid()}@example.com`, password: 'AdaObi2024!!', phone } });
  assert.match(own.body.details.fieldErrors.password[0], /built from your name/);
  const withPhone = await call('POST', '/api/auth/register', { body: { ...base, username: `ph_${uid()}`, email: `ph-${uid()}@example.com`, password: `my number 0${phone.slice(4)}`, phone } });
  assert.match(withPhone.body.details.fieldErrors.password[0], /phone number/);
  // A reset can't set one either.
  const email = `resetter-${uid()}@example.com`;
  const account = await register(email, 'a decent passphrase');
  const token = crypto.randomBytes(32).toString('hex');
  await db.query(`INSERT INTO password_reset_tokens(token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '30 minutes')`,
    [crypto.createHash('sha256').update(token).digest('hex'), account.id]);
  assert.equal((await call('POST', '/api/auth/password-reset/complete', { body: { token, password: 'password123' } })).status, 400);
  assert.equal((await call('POST', '/api/auth/password-reset/complete', { body: { token, password: 'Ada!!20242024' } })).status, 422, 'built from the first name');
  assert.equal((await call('POST', '/api/auth/password-reset/complete', { body: { token, password: 'tall green ladder' } })).status, 200);
});

test('limits: reset links are counted per email, people sharing an IP are not blocked together, webhooks are never limited', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const ip = '198.51.100.40';
  const ask = (email) => call('POST', '/api/auth/password-reset/request', { body: { email }, ip });
  const target = `bombed-${uid()}@example.com`;
  const codes = [];
  for (let i = 0; i < 6; i += 1) codes.push((await ask(target)).status);
  assert.equal(codes.at(-1), 429, codes.join());
  assert.equal((await ask(target)).body.error, 'Too many attempts. Please wait a few minutes and try again.', 'plain text, not an object');
  for (let i = 0; i < 6; i += 1) assert.notEqual((await ask(`neighbour-${i}-${uid()}@example.com`)).status, 429, 'other people on the same IP');
  // Payment webhooks: well past the old 120-a-minute API limit, never 429.
  const statuses = await Promise.all(Array.from({ length: 150 }, () => call('POST', '/api/webhooks/flutterwave', { body: {}, ip: '203.0.113.200' })));
  assert.equal(statuses.filter((r) => r.status === 429).length, 0);
  assert.equal((await call('POST', '/API/Webhooks/flutterwave', { body: {}, ip: '203.0.113.200' })).status === 429, false, 'any letter case');
});

test('a body that is not valid JSON is a 400 and is never written to the server log', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const csrf = crypto.randomBytes(24).toString('hex');
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(require('util').inspect(args));
  let res;
  try {
    res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: `csrf_token=${csrf}`, 'X-Forwarded-For': randomIp() },
      body: '{"email":"a@b.co","password":"SECRET-DO-NOT-LOG",}',
    });
  } finally { console.error = original; }
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'The request body is not valid JSON.', code: 'BAD_JSON' });
  assert.ok(!logged.join(' ').includes('SECRET-DO-NOT-LOG'), 'the password never reaches the log');
});

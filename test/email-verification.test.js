// Email verification by a 6-digit code (owner decision, 2026-12-06): a password sign-up gets a code at
// its address and must enter it before using SplitRush; Google sign-ups are verified by Google; older
// unverified members are asked on their next visit. Codes: hashed, 10 minutes, single use, 5 tries,
// 60 seconds apart, 3 an hour. Runs the real app against a THROWAWAY PostgreSQL database; emails are captured.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
process.env.PAYMENT_PROVIDER = 'flutterwave';
delete process.env.DEV_SHOW_EMAIL_CODES;           // a local .env switch must not change these tests
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_emailcode_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base;
const sent = [];        // captured verification-code emails
const welcomes = [];
let failSending = false;

const uid = () => crypto.randomBytes(3).toString('hex');
async function call(method, url, { body, cookie, csrf = true } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const cookies = [csrf ? `csrf_token=${token}` : null, cookie || null].filter(Boolean).join('; ');
  const res = await fetch(`${base}${url}`, {
    method, redirect: 'manual',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': token } : {}),
      'X-Forwarded-For': `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`, ...(cookies ? { Cookie: cookies } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const session = (set.find((c) => c.startsWith('token=')) || '').split(';')[0];
  return { status: res.status, body: json, text, location: res.headers.get('location'), session };
}
async function signUp() {
  const email = `new-${uid()}@example.com`;
  const res = await call('POST', '/api/auth/register', { body: {
    firstName: 'Ada', lastName: 'Obi', username: `user_${uid()}`, email, password: 'a good long password',
    phone: `+23480${String(crypto.randomInt(10000000, 99999999))}`, acceptTerms: true } });
  assert.equal(res.status, 201, res.text);
  return { email, id: res.body.id, cookie: res.session, res };
}
const lastCode = (email) => [...sent].reverse().find((m) => m.to === email);
const backdate = (userId, interval = '2 minutes') => db.query(`UPDATE email_verification_codes SET created_at = created_at - $2::interval WHERE user_id=$1`, [userId, interval]);

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${TEST_DB}`); } catch (error) {
    available = false; console.warn(`[email-verification] skipped: ${error.message}`); return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL); url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect(); await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8')); await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'http://localhost', RUN_JOBS: 'false',
  });
  db = require('../src/config/database');
  pool = db.pool;
  const emailService = require('../src/services/emailService');
  emailService.isConfigured = () => true;
  emailService.sendEmailVerificationCode = async (to, name, code) => { if (failSending) throw new Error('provider down'); sent.push({ to, name, code }); };
  emailService.sendWelcome = async (to) => { welcomes.push(to); };
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`); } catch { /* none */ } finally { await admin.end().catch(() => {}); }
});
const it = (name, fn) => test(name, async (t) => { if (!available) return t.skip('PostgreSQL not available'); await fn(); });

it('sign-up emails a 6-digit code (stored only as a hash); nothing else works until it is entered; the right code verifies', async () => {
  const u = await signUp();
  assert.equal(u.res.body.emailVerificationSent, true);
  const mail = lastCode(u.email);
  assert.match(mail.code, /^\d{6}$/);
  assert.equal(mail.name, 'Ada');
  const { rows: [row] } = await db.query('SELECT code_hash, email, expires_at FROM email_verification_codes WHERE user_id=$1', [u.id]);
  assert.notEqual(row.code_hash, mail.code);
  assert.ok(!row.code_hash.includes(mail.code), 'only a hash');
  const minutes = (new Date(row.expires_at) - Date.now()) / 60000;
  assert.ok(minutes > 9.5 && minutes <= 10, `10 minutes (${minutes})`);
  assert.equal((await db.query('SELECT email_verification_hash FROM users WHERE id=$1', [u.id])).rows[0].email_verification_hash, null, 'no link token any more');

  // The gate: pages go to the verify page (and come back), the API refuses, /api/auth still works.
  const page = await call('GET', '/home/earnings', { cookie: u.cookie });
  assert.equal(page.status, 302);
  assert.equal(page.location, '/home/verify-email?next=%2Fhome%2Fearnings');
  const verifyPage = await call('GET', '/home/verify-email?next=%2Fhome%2Fearnings', { cookie: u.cookie });
  assert.equal(verifyPage.status, 200);
  assert.ok(verifyPage.text.includes('n***@example.com') && !verifyPage.text.includes(u.email), 'masked address');
  assert.equal((await call('GET', '/api/wallet', { cookie: u.cookie })).body.code, 'EMAIL_NOT_VERIFIED');
  assert.equal((await call('GET', '/api/auth/email-verification', { cookie: u.cookie })).body.codeSent, true);

  // Express ignores case in paths, so the gate must not depend on how the URL is written.
  for (const url of ['/API/wallet', '/Api/settings', '/API/memberships', '/API/admin/members']) {
    const res = await call('GET', url, { cookie: u.cookie });
    assert.deepEqual([res.status, res.body.code], [403, 'EMAIL_NOT_VERIFIED'], url);
  }
  assert.equal((await call('PATCH', '/API/settings/profile', { cookie: u.cookie, body: { displayName: 'Sneaky Name' } })).body.code, 'EMAIL_NOT_VERIFIED');
  const raw = await new Promise((resolve, reject) => {     // a full URL in the request line
    const socket = require('net').connect(server.address().port, '127.0.0.1', () => socket.write(`GET http://x/api/wallet HTTP/1.1\r\nHost: x\r\nCookie: ${u.cookie}\r\nConnection: close\r\n\r\n`));
    let data = ''; socket.on('data', (d) => { data += d; }); socket.on('end', () => resolve(data)); socket.on('error', reject);
  });
  assert.match(raw, /^HTTP\/1\.1 403/);
  assert.equal((await call('GET', '/', { cookie: u.cookie })).status, 200, 'public pages still open');

  // A wrong code counts; the right one verifies, sends the welcome email, and opens everything.
  const wrong = mail.code === '000000' ? '111111' : '000000';
  const bad = await call('POST', '/api/auth/email-verification', { cookie: u.cookie, body: { code: wrong } });
  assert.deepEqual([bad.status, bad.body.code, bad.body.error], [403, 'WRONG_CODE', "That code isn't right. You have 4 tries left."]);
  const ok = await call('POST', '/api/auth/email-verification', { cookie: u.cookie, body: { code: mail.code } });
  assert.equal(ok.status, 200);
  assert.equal((await db.query('SELECT email_verified FROM users WHERE id=$1', [u.id])).rows[0].email_verified, true);
  assert.ok(welcomes.includes(u.email), 'welcome email after verifying');
  assert.equal((await call('GET', '/home/earnings', { cookie: u.cookie })).status, 200);
  assert.equal((await call('GET', '/api/wallet', { cookie: u.cookie })).status, 200);
  assert.equal((await call('GET', '/home/verify-email?next=%2Fhome%2Fearnings', { cookie: u.cookie })).location, '/home/earnings', 'already verified: straight back');
  assert.equal((await call('POST', '/api/auth/email-verification', { cookie: u.cookie, body: { code: mail.code } })).body.message, 'Your email address is already verified.');
  assert.equal((await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='auth.email_verified'`, [u.id])).rowCount, 1);
});

it('codes: single use, 10 minutes, 5 tries; a new code cancels the old one; 60 seconds apart and 3 an hour', async () => {
  const u = await signUp();
  const first = lastCode(u.email).code;
  assert.equal((await call('POST', '/api/auth/email-verification/code', { cookie: u.cookie })).body.code, 'CODE_TOO_SOON', '60 seconds between codes');
  await backdate(u.id);
  const again = await call('POST', '/api/auth/email-verification/code', { cookie: u.cookie });
  assert.equal(again.status, 202);
  assert.match(again.body.message, /^We sent a 6-digit code to n\*\*\*@example\.com/);
  const second = lastCode(u.email).code;
  if (first !== second) {
    assert.equal((await call('POST', '/api/auth/email-verification', { cookie: u.cookie, body: { code: first } })).body.code, 'WRONG_CODE', 'the old code no longer works');
  }
  await backdate(u.id);
  assert.equal((await call('POST', '/api/auth/email-verification/code', { cookie: u.cookie })).status, 202, 'third this hour');
  await backdate(u.id);
  assert.equal((await call('POST', '/api/auth/email-verification/code', { cookie: u.cookie })).body.code, 'RATE_LIMITED', 'no fourth within the hour');

  // Expiry.
  const v = await signUp();
  const code = lastCode(v.email).code;
  await db.query(`UPDATE email_verification_codes SET expires_at = now() - interval '1 second' WHERE user_id=$1`, [v.id]);
  assert.equal((await call('POST', '/api/auth/email-verification', { cookie: v.cookie, body: { code } })).body.code, 'CODE_EXPIRED');

  // Five wrong tries end the code.
  const w = await signUp();
  const good = lastCode(w.email).code;
  const bad = good === '000000' ? '111111' : '000000';
  const answers = [];
  for (let i = 0; i < 5; i += 1) answers.push((await call('POST', '/api/auth/email-verification', { cookie: w.cookie, body: { code: bad } })).body.code);
  assert.deepEqual(answers, ['WRONG_CODE', 'WRONG_CODE', 'WRONG_CODE', 'WRONG_CODE', 'CODE_EXPIRED']);
  assert.equal((await call('POST', '/api/auth/email-verification', { cookie: w.cookie, body: { code: good } })).body.code, 'CODE_EXPIRED', 'even the right code is dead now');
  assert.equal((await call('POST', '/api/auth/email-verification', { cookie: w.cookie, body: { code: '12ab56' } })).status, 400, 'six digits only');
});

it('a failed sign-up email never fails the sign-up; the verify page can send a new code', async () => {
  failSending = true;
  let u;
  try { u = await signUp(); } finally { failSending = false; }
  assert.equal(u.res.body.emailVerificationSent, false);
  const st = (await call('GET', '/api/auth/email-verification', { cookie: u.cookie })).body;
  assert.deepEqual([st.verified, st.codeSent], [false, false], 'the page will send one when it opens');
  const sentNow = await call('POST', '/api/auth/email-verification/code', { cookie: u.cookie });
  assert.equal(sentNow.status, 202);
  assert.equal((await call('POST', '/api/auth/email-verification', { cookie: u.cookie, body: { code: lastCode(u.email).code } })).status, 200);
});

it('Google sign-ups (verified by Google) and verified members are never stopped; older unverified members are asked on their next visit', async () => {
  const { rows: [g] } = await db.query(
    `INSERT INTO users(email, full_name, role, email_verified) VALUES ($1,'Gina Google','user',true) RETURNING id, token_version`, [`g-${uid()}@example.com`]);
  await db.query('INSERT INTO wallets(user_id) VALUES ($1)', [g.id]);
  const jwt = require('jsonwebtoken');
  const cookieFor = (u) => `token=${jwt.sign({ sub: u.id, tokenVersion: u.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`;
  assert.equal((await call('GET', '/home', { cookie: cookieFor(g) })).status, 200);
  assert.equal((await call('GET', '/home/verify-email', { cookie: cookieFor(g) })).location, '/home');
  const { rows: [old] } = await db.query(
    `INSERT INTO users(email, full_name, role, email_verified, password_hash) VALUES ($1,'Old Member','user',false,'x') RETURNING id, token_version`, [`old-${uid()}@example.com`]);
  assert.equal((await call('GET', '/home', { cookie: cookieFor(old) })).location, '/home/verify-email?next=%2Fhome');
  assert.equal((await call('GET', '/admin/dashboard', { cookie: cookieFor(old) })).location, '/home/verify-email?next=%2Fadmin%2Fdashboard');
  assert.equal((await call('GET', '/api/auth/email-verification', { cookie: cookieFor(old) })).body.codeSent, false);
  // The return address is only ever a SplitRush page.
  const page = await call('GET', '/home/verify-email?next=https%3A%2F%2Fevil.example', { cookie: cookieFor(old) });
  assert.ok(page.text.includes('data-next="/home"'));
});

it('development only: with DEV_SHOW_EMAIL_CODES a code that can\'t be emailed is printed in the terminal and still works; never in production', async () => {
  const devCodes = require('../src/utils/devCodes');
  const printed = [];
  const originalWarn = console.warn;
  failSending = true;
  process.env.DEV_SHOW_EMAIL_CODES = 'true';
  console.warn = (line) => { printed.push(String(line)); };
  let u;
  try {
    u = await signUp();
    assert.equal(u.res.body.emailVerificationSent, true);
    const line = printed.find((l) => l.includes(u.email));
    assert.match(line, /^\[dev\] Email verification code for .+: \d{6} /);
    const code = line.match(/: (\d{6}) /)[1];
    assert.equal((await call('POST', '/api/auth/email-verification', { cookie: u.cookie, body: { code } })).status, 200);
    process.env.NODE_ENV = 'production';
    assert.equal(devCodes.enabled(), false, 'never in production');
  } finally {
    failSending = false;
    console.warn = originalWarn;
    delete process.env.DEV_SHOW_EMAIL_CODES;
    process.env.NODE_ENV = 'development';
  }
});

// Settings (design/SETTINGS.md Part 14, backend): authentication, CSRF, ownership, profile, email
// change, notification preference, password change, sign out of other devices, payout account (bank
// name check, password, encryption, one active account, 72h hold, admin review) and the approved
// withdrawal guard. Runs the real Express app against a THROWAWAY PostgreSQL database built from
// db/schema.sql (dropped afterwards). Flutterwave and Resend are faked; nothing leaves the machine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
process.env.PAYMENT_PROVIDER = 'flutterwave';
delete process.env.PAYSTACK_SECRET_KEY;
delete process.env.PAYSTACK_DVA_PREFERRED_BANK;
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_settings_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let bcrypt; let wallet; let emailService; let notifications;

// ---- Fakes: Flutterwave (banks, name lookup, transfers) and email ---------------------------------
const BANK_NAMES = { '0123456789': 'ADA OKAFOR', '1234509876': 'OKAFOR ADA N', '5555566666': 'TUNDE BAKARE' };
const flwCalls = [];
let realFetch;
async function fakeFlutterwave(url, options = {}) {
  const u = new URL(url);
  const body = options.body ? JSON.parse(options.body) : {};
  flwCalls.push({ path: u.pathname, body });
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  if (u.pathname.endsWith('/banks/NG')) return json(200, { status: 'success', data: [{ id: 1, code: '044', name: 'Access Bank' }, { id: 2, code: '058', name: 'GTBank' }] });
  if (u.pathname.endsWith('/accounts/resolve')) {
    const name = BANK_NAMES[body.account_number];
    return name
      ? json(200, { status: 'success', data: { account_number: body.account_number, account_name: name } })
      : json(400, { status: 'error', message: 'PROVIDER SECRET DETAIL: account lookup failed' });
  }
  if (u.pathname.endsWith('/transfers')) return json(200, { status: 'success', data: { id: 9911, status: 'NEW' } });
  return json(404, { status: 'error', message: 'not faked' });
}
const sentEmails = [];

async function api(user, method, url, body, { csrf = true, token } = {}) {
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const session = token || (user && jwt.sign({ sub: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }));
  const cookies = [csrf ? `csrf_token=${csrfToken}` : null, session ? `token=${session}` : null].filter(Boolean).join('; ');
  const response = await realFetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json',
      ...(csrf ? { 'X-CSRF-Token': csrfToken } : {}),
      'X-Forwarded-For': `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`,
      ...(cookies ? { Cookie: cookies } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const setCookie = response.headers.get('set-cookie') || '';
  const newToken = (setCookie.match(/(?:^|,\s*)token=([^;]+)/) || [])[1] || null;
  return { status: response.status, body: json, text, location: response.headers.get('location'), newToken };
}

const uid = () => crypto.randomBytes(3).toString('hex');
const PASSWORD = 'correct horse battery';
async function makeUser({ first = 'Ada', last = 'Okafor', role = 'user', password = PASSWORD, google = false } = {}) {
  const hash = password ? await bcrypt.hash(password, 4) : null;
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,username,full_name,first_name,last_name,role,email_verified,password_hash,phone)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8) RETURNING id, email, token_version`,
    [`${first.toLowerCase()}-${uid()}@example.com`, `${first.toLowerCase()}_${uid()}`, `${first} ${last}`, first, last, role, hash,
      `+2348${String(crypto.randomInt(100000000, 999999999))}`]);
  await db.query('INSERT INTO wallets(user_id, available_balance) VALUES ($1, 2000000)', [u.id]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  if (google) await db.query(`INSERT INTO oauth_accounts(user_id,provider,provider_user_id) VALUES ($1,'google',$2)`, [u.id, `g-${uid()}`]);
  return u;
}
const reload = async (u) => ({ ...u, ...(await db.query('SELECT token_version, email FROM users WHERE id=$1', [u.id])).rows[0] });
const activeRow = async (userId) => (await db.query('SELECT * FROM withdrawal_accounts WHERE user_id=$1 AND is_active', [userId])).rows[0];
const endHold = (userId) => db.query(`UPDATE withdrawal_accounts SET withdrawals_enabled_at = now() - interval '1 minute' WHERE user_id=$1 AND is_active`, [userId]);

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${TEST_DB}`); } catch (error) {
    available = false; console.warn(`[settings] skipped: ${error.message}`); return;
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
  });
  realFetch = global.fetch;
  global.fetch = (u, o) => (String(u).startsWith('http://127.0.0.1') ? realFetch(u, o) : fakeFlutterwave(u, o));
  jwt = require('jsonwebtoken');
  bcrypt = require('bcryptjs');
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
  notifications = require('../src/services/notificationService');
  emailService = require('../src/services/emailService');
  emailService.isConfigured = () => true;
  emailService.sendEmailChange = async (to, link) => { sentEmails.push({ kind: 'change', to, link }); };
  emailService.sendSecurityAlert = async (to, name, message) => { sentEmails.push({ kind: 'alert', to, message }); };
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
const it = (name, fn) => test(name, async (t) => { if (!available) return t.skip('PostgreSQL not available'); await fn(); });

// ---- Security --------------------------------------------------------------------------------------
const ROUTES = [
  ['GET', '/api/settings'], ['PATCH', '/api/settings/profile'], ['POST', '/api/settings/email/change'], ['POST', '/api/settings/email/cancel'],
  ['POST', '/api/settings/payout-account/resolve'], ['POST', '/api/settings/payout-account'], ['PATCH', '/api/settings/notifications'],
  ['POST', '/api/settings/password'], ['POST', '/api/settings/sessions/revoke-others'],
];

it('every Settings route rejects signed-out requests, and the page sends visitors to sign in', async () => {
  for (const [method, url] of ROUTES) {
    const res = await api(null, method, url, method === 'GET' ? undefined : {});
    assert.equal(res.status, 401, `${method} ${url}`);
  }
  const page = await api(null, 'GET', '/home/settings');
  assert.equal(page.status, 302);
  assert.match(page.location, /auth=login/);
});

it('every changing Settings route needs the CSRF token', async () => {
  const u = await makeUser();
  for (const [method, url] of ROUTES.filter(([m]) => m !== 'GET')) {
    const res = await api(u, method, url, {}, { csrf: false });
    assert.equal(res.status, 403, `${method} ${url}`);
  }
});

it('the old "add a bank account" API is gone: accounts are only added in Settings', async () => {
  const u = await makeUser();
  const res = await api(u, 'POST', '/api/wallet/withdrawal-accounts', { bankName: 'Access Bank', bankCode: '044', accountNumber: '0123456789' });
  assert.equal(res.status, 404);
});

// ---- Profile ---------------------------------------------------------------------------------------
it('display name: valid names save and persist; bad ones are refused; first/last name and username never change', async () => {
  const u = await makeUser();
  const ok = await api(u, 'PATCH', '/api/settings/profile', { displayName: "  Ada   O'Kafor-Eze " });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.displayName, "Ada O'Kafor-Eze");
  for (const bad of ['A', '12345', 'Ada www.spam.com', 'Ada <b>', 'x'.repeat(51), 'https://x.ng']) {
    const res = await api(u, 'PATCH', '/api/settings/profile', { displayName: bad });
    assert.equal(res.status, 422, bad);
  }
  const extra = await api(u, 'PATCH', '/api/settings/profile', { displayName: 'Ada Eze', username: 'hacker', firstName: 'X' });
  assert.equal(extra.status, 400, 'unknown fields are refused');
  const view = await api(u, 'GET', '/api/settings');
  assert.equal(view.body.displayName, "Ada O'Kafor-Eze");
  assert.equal(view.body.firstName, 'Ada');
  assert.equal(view.body.lastName, 'Okafor');
  assert.equal(view.body.signInMethod, 'password');
  assert.match(view.body.phoneMasked, /^\+234 \*\*\* \*\*\* \d{4}$/);
  for (const secret of ['password_hash', 'passwordHash', 'token_version', 'phone"']) assert.ok(!view.text.includes(secret), secret);
});

// ---- Email change -----------------------------------------------------------------------------------
it('email change: needs the current password, refuses taken addresses, keeps the old email until the link is used', async () => {
  const u = await makeUser();
  const other = await makeUser({ first: 'Bola' });
  const wrong = await api(u, 'POST', '/api/settings/email/change', { newEmail: 'new@example.com', password: 'not my password' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error, 'The current password you entered is incorrect.');
  const taken = await api(u, 'POST', '/api/settings/email/change', { newEmail: other.email.toUpperCase(), password: PASSWORD });
  assert.equal(taken.status, 409);

  sentEmails.length = 0;
  const newEmail = `ada-new-${uid()}@example.com`;
  const started = await api(u, 'POST', '/api/settings/email/change', { newEmail, password: PASSWORD });
  assert.equal(started.status, 202);
  assert.match(started.body.message, /current email stays active until you confirm/);
  const link = sentEmails.find((e) => e.kind === 'change');
  assert.equal(link.to, newEmail, 'the link goes to the NEW address');
  const alert = sentEmails.find((e) => e.kind === 'alert');
  assert.equal(alert.to, u.email, 'the alert goes to the CURRENT address');
  assert.ok(!alert.message.includes(newEmail), 'the new address is masked in the alert');
  const token = new URL(link.link).searchParams.get('token');
  const { rows: [reqRow] } = await db.query('SELECT * FROM email_change_requests WHERE user_id=$1 AND used_at IS NULL AND cancelled_at IS NULL', [u.id]);
  assert.notEqual(reqRow.token_hash, token, 'only a hash of the token is stored');
  assert.equal((await reload(u)).email, u.email, 'still the old email');
  const view = await api(u, 'GET', '/api/settings');
  assert.equal(view.body.pendingEmail.newEmail, newEmail);

  const done = await api(null, 'GET', `/verify-email-change?token=${token}`);
  assert.equal(done.status, 200);
  assert.match(done.text, /Email address changed/);
  const after = await db.query('SELECT email, email_verified, credentials_changed_at FROM users WHERE id=$1', [u.id]);
  assert.equal(after.rows[0].email, newEmail);
  assert.equal(after.rows[0].email_verified, true);
  assert.ok(after.rows[0].credentials_changed_at);
  assert.ok(sentEmails.some((e) => e.kind === 'alert' && e.to === u.email && /was changed/.test(e.message)), 'old address told after the swap');
  const reused = await api(null, 'GET', `/verify-email-change?token=${token}`);
  assert.match(reused.text, /Invalid link/);
  const { rows: audits } = await db.query(`SELECT action, details FROM audit_logs WHERE user_id=$1 AND action LIKE 'settings.email_change%'`, [u.id]);
  assert.deepEqual(audits.map((a) => a.action).sort(), ['settings.email_change.completed', 'settings.email_change.requested']);
  assert.ok(!JSON.stringify(audits).includes(newEmail), 'audit rows hold masked addresses only');
});

it('email change: expired links and addresses taken before the swap are refused', async () => {
  const u = await makeUser();
  sentEmails.length = 0;
  const target = `late-${uid()}@example.com`;
  await api(u, 'POST', '/api/settings/email/change', { newEmail: target, password: PASSWORD });
  const token = new URL(sentEmails.find((e) => e.kind === 'change').link).searchParams.get('token');
  await db.query(`UPDATE email_change_requests SET expires_at = now() - interval '1 minute' WHERE user_id=$1`, [u.id]);
  assert.match((await api(null, 'GET', `/verify-email-change?token=${token}`)).text, /Link expired/);

  sentEmails.length = 0;
  await api(u, 'POST', '/api/settings/email/change', { newEmail: target, password: PASSWORD });
  const token2 = new URL(sentEmails.find((e) => e.kind === 'change').link).searchParams.get('token');
  await db.query(`UPDATE users SET email=$2 WHERE id=(SELECT id FROM users WHERE id<>$1 ORDER BY created_at LIMIT 1)`, [u.id, target]);
  assert.match((await api(null, 'GET', `/verify-email-change?token=${token2}`)).text, /already in use/);
  assert.equal((await reload(u)).email, u.email);
});

// ---- Google-only accounts ---------------------------------------------------------------------------
it('Google-only accounts: shown as Google sign-in, and must add a password before email, payout or password changes', async () => {
  const g = await makeUser({ password: null, google: true });
  const view = await api(g, 'GET', '/api/settings');
  assert.equal(view.body.signInMethod, 'google');
  assert.equal(view.body.hasPassword, false);
  const email = await api(g, 'POST', '/api/settings/email/change', { newEmail: `g-${uid()}@example.com`, password: 'anything at all' });
  assert.equal(email.body.code, 'NO_PASSWORD');
  const payout = await api(g, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', password: 'anything at all' });
  assert.equal(payout.body.code, 'NO_PASSWORD');
  const resolve = await api(g, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '0123456789' });
  assert.equal(resolve.body.code, 'NO_PASSWORD');
  const both = await makeUser({ google: true });
  assert.equal((await api(both, 'GET', '/api/settings')).body.signInMethod, 'both');
});

it('Settings menu groups the sections and each row opens its own page with only the forms that work for it', async () => {
  const pass = await makeUser();
  const hub = await api(pass, 'GET', '/home/settings');
  assert.equal(hub.status, 200);
  const sections = ['profile', 'contact', 'payout', 'close-account', 'notifications', 'security', 'privacy'];
  assert.ok(hub.text.includes('>Your account</h2>') && hub.text.includes('>Settings</h2>'), 'two groups');
  const order = sections.map((key) => hub.text.indexOf(`href="/home/settings/${key}"`));
  assert.ok(order.every((i) => i > 0), 'every section is linked');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'Your account (profile, contact, payout, close account), then Settings');
  assert.ok(hub.text.includes('data-sign-out') && !hub.text.includes('<dialog'), 'menu page: log out, no forms');
  assert.ok(hub.text.includes('href="/home/settings"'), 'header avatar links to Settings');

  const expect = {
    profile: ['data-dialog="profile"', "Usernames can't be changed yet."],
    contact: ['data-dialog="email"', '/contact?category=account_security'],
    payout: ['data-dialog="payout"', "You haven't added a payout account yet."],
    'close-account': ['Contact support to close account'],
    notifications: ['data-email-reminders'],
    security: ['data-dialog="password"', 'data-dialog="sessions"'],
    privacy: ['Your bank details are never shown to other users.', 'href="/terms"'],
  };
  for (const key of sections) {
    const page = await api(pass, 'GET', `/home/settings/${key}`);
    assert.equal(page.status, 200, key);
    for (const part of expect[key]) assert.ok(page.text.includes(part), `${key}: ${part}`);
    assert.ok(page.text.includes('href="/home/settings" aria-label="Back to settings"'), `${key}: back to the menu`);
    assert.ok(!/type="file"/.test(page.text) && !/name="phone"/.test(page.text), 'no avatar upload (S10) or phone form (S4)');
    const others = Object.entries(expect).filter(([k]) => k !== key).flatMap(([, parts]) => parts.filter((p) => p.startsWith('data-dialog')));
    for (const other of others) assert.ok(!page.text.includes(other), `${key} page must not carry ${other}`);
  }
  assert.equal((await api(pass, 'GET', '/home/settings/nope')).status, 404);
  assert.equal((await api(null, 'GET', '/home/settings/payout')).status, 302, 'signed out -> sign in');

  const google = await makeUser({ password: null, google: true });
  const sec = await api(google, 'GET', '/home/settings/security');
  assert.ok(!sec.text.includes('data-form="password"'), 'Google-only: no password form');
  assert.ok(sec.text.includes('Email me a link to add a password'));
  assert.ok(!(await api(google, 'GET', '/home/settings/contact')).text.includes('data-form="email"'));
  assert.ok(!(await api(google, 'GET', '/home/settings/payout')).text.includes('data-dialog="payout"'));
});

// ---- Notifications ------------------------------------------------------------------------------------
it('email reminders switch: saves, persists, stops only optional emails; the bell is unaffected', async () => {
  const u = await makeUser();
  assert.equal((await api(u, 'GET', '/api/settings')).body.emailReminders, true, 'on by default');
  assert.equal((await api(u, 'PATCH', '/api/settings/notifications', { emailReminders: 'no' })).status, 400);
  const off = await api(u, 'PATCH', '/api/settings/notifications', { emailReminders: false });
  assert.equal(off.status, 200);
  assert.equal((await api(u, 'GET', '/api/settings')).body.emailReminders, false);

  await db.query('UPDATE notifications SET emailed_at = now() WHERE emailed_at IS NULL');   // only this test's rows below
  await notifications.notify(db, u.id, 'access_check', 'Do you still have access?');
  await notifications.notify(db, u.id, 'renewal_received', 'A member renewed.');
  await notifications.notify(db, u.id, 'withdrawal_paid', 'Money sent.');
  await notifications.notify(db, u.id, 'security_alert', 'Security.');
  const sent = [];
  const fakeEmail = { isConfigured: () => true, sendNotification: async (to, name, message) => { sent.push(message); } };
  await notifications.sendPendingEmails(db, fakeEmail);
  assert.deepEqual(sent.sort(), ['Money sent.', 'Security.']);
  const { rows } = await db.query('SELECT type, emailed_at FROM notifications WHERE user_id=$1', [u.id]);
  assert.equal(rows.length, 4, 'all four are in the bell');
  assert.ok(rows.every((r) => r.emailed_at), 'skipped ones are not retried');

  await api(u, 'PATCH', '/api/settings/notifications', { emailReminders: true });
  await notifications.notify(db, u.id, 'confirm_access', 'Please confirm.');
  sent.length = 0;
  await notifications.sendPendingEmails(db, fakeEmail);
  assert.deepEqual(sent, ['Please confirm.']);
});

// ---- Password and sessions ----------------------------------------------------------------------------
it('password change: right current password, S9 rule, new session here and every other session ended', async () => {
  const u = await makeUser();
  const wrong = await api(u, 'POST', '/api/settings/password', { currentPassword: 'nope nope nope', newPassword: 'brand new password 1', confirmPassword: 'brand new password 1' });
  assert.equal(wrong.status, 403);
  const mismatch = await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: 'brand new password 1', confirmPassword: 'brand new password 2' });
  assert.equal(mismatch.status, 400);
  const short = await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: 'short', confirmPassword: 'short' });
  assert.equal(short.status, 400);
  const long = 'x'.repeat(73);
  assert.equal((await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: long, confirmPassword: long })).status, 400);
  const asEmail = await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: u.email, confirmPassword: u.email });
  assert.equal(asEmail.status, 422);
  const same = await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: PASSWORD, confirmPassword: PASSWORD });
  assert.equal(same.body.code, 'PASSWORD_UNCHANGED');

  const otherDevice = jwt.sign({ sub: u.id, tokenVersion: u.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const changed = await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: 'brand new password 1', confirmPassword: 'brand new password 1' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.message, 'Your password has been changed.');
  assert.ok(changed.newToken && changed.newToken !== otherDevice, 'a new session cookie for this device');
  assert.equal((await api(null, 'GET', '/api/settings', undefined, { token: otherDevice })).status, 401, 'old session ended');
  assert.equal((await api(null, 'GET', '/api/settings', undefined, { token: changed.newToken })).status, 200, 'this device continues');
  const login = await api(null, 'POST', '/api/auth/login', { email: u.email, password: 'brand new password 1' });
  assert.equal(login.status, 200);
  const { rows: [row] } = await db.query('SELECT credentials_changed_at, password_hash FROM users WHERE id=$1', [u.id]);
  assert.ok(row.credentials_changed_at);
  assert.ok(!changed.text.includes(row.password_hash) && !changed.text.includes('brand new password'));
  const { rows: alerts } = await db.query(`SELECT 1 FROM notifications WHERE user_id=$1 AND type='security_alert'`, [u.id]);
  assert.equal(alerts.length, 1);
  const { rows: audits } = await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='settings.password.changed'`, [u.id]);
  assert.equal(audits.length, 1);
});

it('wrong current password is rate limited: 5 per 15 minutes per user', async () => {
  const u = await makeUser();
  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    statuses.push((await api(u, 'POST', '/api/settings/password', { currentPassword: `wrong-${i}-xxxx`, newPassword: 'brand new password 1', confirmPassword: 'brand new password 1' })).status);
  }
  assert.deepEqual(statuses, [403, 403, 403, 403, 403, 429]);
  const res = await api(u, 'POST', '/api/settings/email/change', { newEmail: `x-${uid()}@example.com`, password: PASSWORD });
  assert.equal(res.status, 429, 'shared across the routes that ask for the password');
  assert.equal(res.body.error, 'Too many attempts. Please wait a few minutes and try again.');
});

it('sign out of other devices ends every other session and keeps this one', async () => {
  const u = await makeUser();
  const otherDevice = jwt.sign({ sub: u.id, tokenVersion: u.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const res = await api(u, 'POST', '/api/settings/sessions/revoke-others', {});
  assert.equal(res.status, 200);
  assert.equal(res.body.message, "You've been signed out of all other devices.");
  assert.equal((await api(null, 'GET', '/api/settings', undefined, { token: otherDevice })).status, 401);
  assert.equal((await api(null, 'GET', '/api/settings', undefined, { token: res.newToken })).status, 200);
  const { rows } = await db.query(`SELECT 1 FROM notifications WHERE user_id=$1 AND type='security_alert'`, [u.id]);
  assert.equal(rows.length, 1);
});

// ---- Payout account ----------------------------------------------------------------------------------
it('payout account: the bank name comes from the bank (preview), failures are blocked with our own message', async () => {
  const u = await makeUser();
  const ok = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '0123456789' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { bankName: 'Access Bank', maskedNumber: '******6789', accountName: 'ADA OKAFOR', nameMatched: true, message: null });
  assert.ok(!ok.text.includes('0123456789'), 'never the full number');
  const mismatch = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '5555566666' });
  assert.equal(mismatch.body.nameMatched, false);
  const failed = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '9999999999' });
  assert.equal(failed.status, 422);
  assert.equal(failed.body.error, "We couldn't verify this bank account. Check the bank and account number and try again.");
  assert.ok(!failed.text.includes('PROVIDER SECRET'), 'provider messages never reach the browser');
  assert.equal((await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '999', accountNumber: '0123456789' })).status, 422, 'unknown bank');
  assert.equal((await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '12345' })).status, 400);
  const typedName = await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', password: PASSWORD, accountName: 'ME' });
  assert.equal(typedName.status, 400, 'the account name cannot be sent by the browser');
});

it('payout account: password required; a matching name is verified, encrypted, active, on a 72h hold, alerted and audited', async () => {
  const u = await makeUser();
  assert.equal((await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789' })).status, 400);
  assert.equal((await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', password: 'wrong password' })).status, 403);
  const saved = await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', password: PASSWORD });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.account.status, 'verified');
  assert.equal(saved.body.account.maskedNumber, '******6789');
  assert.equal(saved.body.account.onHold, true);
  assert.match(saved.body.message, /^Your payout account has been updated\. Withdrawals to this account will be available from \d{1,2} \w{3} \d{4}, \d{1,2}:\d{2} [ap]m\.$/);
  assert.ok(!saved.text.includes('0123456789'));
  const row = await activeRow(u.id);
  assert.equal(row.account_number, null, 'never stored in plain text');
  assert.ok(Buffer.isBuffer(row.account_number_enc));
  assert.equal(require('../src/services/payoutAccountService').accountNumberFor(row), '0123456789');
  const holdHours = (new Date(row.withdrawals_enabled_at) - Date.now()) / 3600000;
  assert.ok(holdHours > 71.9 && holdHours <= 72, `72h hold (${holdHours})`);
  const { rows: [n] } = await db.query(`SELECT message FROM notifications WHERE user_id=$1 AND type='security_alert'`, [u.id]);
  assert.match(n.message, /payout account was set to Access Bank \*\*\*\*\*\*6789/);
  const { rows: [a] } = await db.query(`SELECT details FROM audit_logs WHERE user_id=$1 AND action='payout_account.added'`, [u.id]);
  assert.deepEqual({ bank: a.details.bank_name, last4: a.details.last4, status: a.details.status }, { bank: 'Access Bank', last4: '6789', status: 'verified' });
  assert.ok(!JSON.stringify(a.details).includes('0123456789'));
  const fourth = await api(u, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: '1234509876', password: PASSWORD });
  assert.equal(fourth.status, 429, 'saves are limited to 3 a day per user');
});

it('payout account: a change deactivates the old account in the same save; only one is ever active', async () => {
  const u = await makeUser();
  await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', password: PASSWORD });
  const first = await activeRow(u.id);
  const changed = await api(u, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: '1234509876', password: PASSWORD });
  assert.equal(changed.status, 201);
  const { rows } = await db.query('SELECT id, is_active, deactivated_at, bank_name FROM withdrawal_accounts WHERE user_id=$1 ORDER BY created_at', [u.id]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, first.id);
  assert.equal(rows[0].is_active, false);
  assert.ok(rows[0].deactivated_at);
  assert.equal(rows[1].is_active, true);
  assert.equal(rows[1].bank_name, 'GTBank');
  const { rows: [a] } = await db.query(`SELECT details FROM audit_logs WHERE user_id=$1 AND action='payout_account.changed'`, [u.id]);
  assert.equal(a.details.replaced, first.id);
  const again = await api(u, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: '1234509876', password: PASSWORD });
  assert.equal(again.body.code, 'SAME_PAYOUT_ACCOUNT', 'saving the current account again changes nothing');
});

it('withdrawal guard: blocked during the hold and while not verified; another user cannot use or see the account', async () => {
  const u = await makeUser();
  await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', password: PASSWORD });
  const account = await activeRow(u.id);
  await assert.rejects(() => wallet.withdraw(u.id, account.id, 600000, `k-${uid()}`, 'spending'), (e) => e.code === 'ACCOUNT_COOLING_OFF');
  const stranger = await makeUser({ first: 'Tunde', last: 'Bakare' });
  await assert.rejects(() => wallet.withdraw(stranger.id, account.id, 600000, `k-${uid()}`, 'spending'), (e) => e.code === 'NO_PAYOUT_ACCOUNT');
  assert.deepEqual((await api(stranger, 'GET', '/api/wallet/withdrawal-accounts')).body, []);
  const mine = await api(u, 'GET', '/api/wallet/withdrawal-accounts');
  assert.equal(mine.body.length, 1);
  assert.equal(mine.body[0].maskedNumber, '******6789');
  assert.ok(!mine.text.includes('0123456789'));

  // An old (deactivated) account can't be withdrawn to either.
  await api(u, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: '1234509876', password: PASSWORD });
  await db.query(`UPDATE withdrawal_accounts SET withdrawals_enabled_at = now() - interval '1 minute' WHERE user_id=$1`, [u.id]);
  await assert.rejects(() => wallet.withdraw(u.id, account.id, 600000, `k-${uid()}`, 'spending'), (e) => e.code === 'NO_PAYOUT_ACCOUNT');
  const current = await activeRow(u.id);
  const ok = await wallet.withdraw(u.id, current.id, 600000, `k-${uid()}`, 'spending');
  assert.equal(ok.status, 'pending_review', 'verified and past the hold: the existing withdrawal flow runs unchanged');
});

it('name mismatch: pending review, admins asked; withdrawals wait for another admin to approve', async () => {
  const u = await makeUser();                                    // Ada Okafor
  const adminA = await makeUser({ first: 'Admin', last: 'One', role: 'admin' });
  const adminB = await makeUser({ first: 'Admin', last: 'Two', role: 'admin' });
  const saved = await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '5555566666', password: PASSWORD });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.account.status, 'pending_review');
  assert.match(saved.body.message, /doesn't match the name on your SplitRush account/);
  const account = await activeRow(u.id);
  const { rows: asked } = await db.query(`SELECT user_id FROM notifications WHERE type='payout_account_review' AND data->>'payoutAccountId'=$1`, [account.id]);
  assert.ok(asked.some((r) => r.user_id === adminA.id) && asked.some((r) => r.user_id === adminB.id));
  await endHold(u.id);
  await assert.rejects(() => wallet.withdraw(u.id, account.id, 600000, `k-${uid()}`, 'spending'), (e) => e.code === 'PAYOUT_ACCOUNT_NOT_VERIFIED');

  assert.equal((await api(u, 'POST', `/api/admin/payout-accounts/${account.id}/review`, { decision: 'verified' })).status, 403, 'members cannot review');
  assert.equal((await api(adminA, 'POST', `/api/admin/payout-accounts/${account.id}/review`, { decision: 'rejected', note: 'short' })).status, 400);
  const approved = await api(adminA, 'POST', `/api/admin/payout-accounts/${account.id}/review`, { decision: 'verified', note: 'Checked with the member.' });
  assert.equal(approved.status, 200);
  const again = await api(adminB, 'POST', `/api/admin/payout-accounts/${account.id}/review`, { decision: 'rejected', note: 'Second look, not theirs' });
  assert.equal(again.status, 409, 'decided once');
  const w = await wallet.withdraw(u.id, account.id, 600000, `k-${uid()}`, 'spending');
  assert.equal(w.status, 'pending_review');
  const { rows: told } = await db.query(`SELECT message FROM notifications WHERE user_id=$1 AND type='payout_account_reviewed'`, [u.id]);
  assert.match(told[0].message, /was approved/);

  // Admins never review their own payout account.
  const own = await api(adminA, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '5555566666', password: PASSWORD });
  assert.equal(own.body.account.status, 'pending_review');
  const ownRow = await activeRow(adminA.id);
  const self = await api(adminA, 'POST', `/api/admin/payout-accounts/${ownRow.id}/review`, { decision: 'verified' });
  assert.equal(self.body.code, 'SELF_REVIEW');
  const rejected = await api(adminB, 'POST', `/api/admin/payout-accounts/${ownRow.id}/review`, { decision: 'rejected', note: 'Name does not belong to this admin' });
  assert.equal(rejected.status, 200);
  await assert.rejects(() => wallet.withdraw(adminA.id, ownRow.id, 600000, `k-${uid()}`, 'spending'), (e) => e.code === 'PAYOUT_ACCOUNT_NOT_VERIFIED');
});

it('/admin/money lists payout accounts awaiting review (masked), with no review form on your own', async () => {
  const member = await makeUser({ first: 'Emeka', last: 'Nwosu' });
  const adminC = await makeUser({ first: 'Admin', last: 'Four', role: 'admin' });
  await api(member, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '5555566666', password: PASSWORD });
  await api(adminC, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '5555566666', password: PASSWORD });
  const page = await api(adminC, 'GET', '/admin/money');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('Payout accounts awaiting review'));
  const memberRow = await activeRow(member.id);
  assert.ok(page.text.includes(`/api/admin/payout-accounts/${memberRow.id}/review`));
  const ownRow = await activeRow(adminC.id);
  assert.ok(!page.text.includes(`/api/admin/payout-accounts/${ownRow.id}/review`), 'no form for the admin\'s own account');
  assert.ok(page.text.includes('Your own payout account: another admin must review it.'));
  assert.ok(page.text.includes('******6666') && !page.text.includes('5555566666'), 'masked only');
});

it('approved withdrawals are sent to the decrypted account number (approved change in sendWithdrawal)', async () => {
  const u = await makeUser();
  const admin = await makeUser({ first: 'Admin', last: 'Three', role: 'admin' });
  await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', password: PASSWORD });
  await endHold(u.id);
  const account = await activeRow(u.id);
  const w = await wallet.withdraw(u.id, account.id, 600000, `k-${uid()}`, 'spending');
  process.env.PAYOUTS_ENABLED = 'true';
  try {
    flwCalls.length = 0;
    const result = await wallet.reviewWithdrawal(admin.id, w.id, 'approve');
    assert.equal(result.status, 'processing');
    const transfer = flwCalls.find((c) => c.path.endsWith('/transfers'));
    assert.equal(transfer.body.account_number, '0123456789');
    assert.equal(transfer.body.account_bank, '044');
    assert.equal(transfer.body.beneficiary_name, 'ADA OKAFOR');
  } finally { process.env.PAYOUTS_ENABLED = 'false'; }
});

it('bank name lookups are rate limited: 10 per hour per user', async () => {
  const u = await makeUser();
  const statuses = [];
  for (let i = 0; i < 11; i += 1) statuses.push((await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '0123456789' })).status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200));
  assert.equal(statuses[10], 429);
});

// ---- Password rule at signup and reset (S9) ------------------------------------------------------------
it('signup uses the same password rule: 10–72 characters, not the email or username', async () => {
  const base = { firstName: 'Kemi', lastName: 'Ade', phone: `+2348${crypto.randomInt(100000000, 999999999)}`, acceptTerms: true };
  const email = `kemi-${uid()}@example.com`;
  const tooLong = await api(null, 'POST', '/api/auth/register', { ...base, username: `kemi_${uid()}`, email, password: 'y'.repeat(73) });
  assert.equal(tooLong.status, 400);
  const asEmail = await api(null, 'POST', '/api/auth/register', { ...base, username: `kemi_${uid()}`, email, password: email });
  assert.equal(asEmail.status, 400);
  assert.match(JSON.stringify(asEmail.body), /can't be your email/);
  const username = `kemi_${uid()}`;
  const asUsername = await api(null, 'POST', '/api/auth/register', { ...base, username, email, password: `${username}` + '' });
  assert.equal(asUsername.status, 400);
});

// ---- Remaining Part 14 checks --------------------------------------------------------------------------
it('profile and preference changes persist after signing out and in again', async () => {
  const u = await makeUser();
  await api(u, 'PATCH', '/api/settings/profile', { displayName: 'Ada Persisted' });
  await api(u, 'PATCH', '/api/settings/notifications', { emailReminders: false });
  await api(u, 'POST', '/api/auth/logout', {});
  const login = await api(null, 'POST', '/api/auth/login', { email: u.email, password: PASSWORD });
  assert.equal(login.status, 200);
  const view = await api(null, 'GET', '/api/settings', undefined, { token: login.newToken });
  assert.equal(view.body.displayName, 'Ada Persisted');
  assert.equal(view.body.emailReminders, false);
});

it('phone numbers never appear on public pages or in listing responses', async () => {
  const host = await makeUser({ first: 'Halima', last: 'Musa' });
  const { rows: [{ phone }] } = await db.query('SELECT phone FROM users WHERE id=$1', [host.id]);
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed) VALUES ($1,$1,'active','approved',true) RETURNING id`, [`svc-${uid()}`]);
  const { rows: [listing] } = await db.query(
    `INSERT INTO subscriptions(owner_id,service_id,title,plan_price,total_seats,status,approval_status,sharing_method)
     VALUES ($1,$2,'Phone check plan',300000,3,'active','approved','invitation') RETURNING id`, [host.id, service.id]);
  const digits = phone.replace(/\D/g, '').slice(-10);
  const viewer = await makeUser({ first: 'Viewer', last: 'One' });
  for (const [who, url] of [[null, '/'], [null, `/subscriptions/${listing.id}`], [null, '/api/subscriptions'], [null, `/api/subscriptions/${listing.id}`],
    [viewer, '/home/explore'], [viewer, `/subscriptions/${listing.id}`]]) {
    const res = await api(who, 'GET', url);
    assert.equal(res.status, 200, url);
    assert.ok(!res.text.replace(/\D/g, ' ').includes(digits) && !res.text.includes(phone), `phone in ${url}`);
  }
  assert.ok((await api(null, 'GET', `/api/subscriptions/${listing.id}`)).text.includes('Phone check plan'), 'the listing itself was returned');
});

it('the bank list comes from the server, cached (Flutterwave is not asked again)', async () => {
  const u = await makeUser();
  const first = await api(u, 'GET', '/api/wallet/banks');
  flwCalls.length = 0;
  const second = await api(u, 'GET', '/api/wallet/banks');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, second.body);
  assert.ok(first.body.some((b) => b.name === 'Access Bank'));
  assert.equal(flwCalls.filter((c) => c.path.endsWith('/banks/NG')).length, 0, 'the second request is served from the server cache');
});

it('starting an email change is limited to 3 an hour per user', async () => {
  const u = await makeUser();
  const statuses = [];
  for (let i = 0; i < 4; i += 1) statuses.push((await api(u, 'POST', '/api/settings/email/change', { newEmail: `n${i}-${uid()}@example.com`, password: PASSWORD })).status);
  assert.deepEqual(statuses, [202, 202, 202, 429]);
  const { rows } = await db.query('SELECT count(*)::int n FROM email_change_requests WHERE user_id=$1 AND used_at IS NULL AND cancelled_at IS NULL', [u.id]);
  assert.equal(rows[0].n, 1, 'a new request replaces the open one');
});

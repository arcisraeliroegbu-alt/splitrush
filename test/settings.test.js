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
process.env.PAYSTACK_SECRET_KEY = 'sk_test_fake_for_tests';   // the fake Paystack below answers every call
delete process.env.PAYSTACK_DVA_PREFERRED_BANK;
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_settings_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let bcrypt; let wallet; let emailService; let notifications;

// ---- Fakes: Paystack (banks, name lookup, recipients) and email ---------------------------------
const fakePaystack = require('./helpers/fakePaystack');
Object.assign(fakePaystack.state.names, { '0123456789': 'ADA OKAFOR', '1234509876': 'OKAFOR ADA N', '5555566666': 'TUNDE BAKARE' });
let realFetch;
const sentEmails = [];

async function api(user, method, url, body, { csrf = true, token } = {}) {
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const session = token || (user && jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }));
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
async function makeUser({ first = 'Ada', last = 'Okafor', role = 'user', password = PASSWORD, google = false, legal = `${first} ${last}` } = {}) {
  const hash = password ? await bcrypt.hash(password, 4) : null;
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,username,full_name,first_name,last_name,role,email_verified,password_hash,phone,legal_name)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8,$9) RETURNING id, email, token_version`,
    [`${first.toLowerCase()}-${uid()}@example.com`, `${first.toLowerCase()}_${uid()}`, `${first} ${last}`, first, last, role, hash,
      `+2348${String(crypto.randomInt(100000000, 999999999))}`, legal]);
  await db.query('INSERT INTO wallets(user_id, available_balance) VALUES ($1, 2000000)', [u.id]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  if (google) await db.query(`INSERT INTO oauth_accounts(user_id,provider,provider_user_id) VALUES ($1,'google',$2)`, [u.id, `g-${uid()}`]);
  return u;
}
const reload = async (u) => ({ ...u, ...(await db.query('SELECT token_version, email FROM users WHERE id=$1', [u.id])).rows[0] });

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
  await require('./support/adminSessions').trustTestAdmins(schema);
  await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'http://localhost',
    WALLET_CHECKOUT_ENABLED: 'true', PAYOUTS_ENABLED: 'false', RUN_JOBS: 'false',
    SUBSCRIPTION_CREDENTIALS_KEY: crypto.randomBytes(32).toString('base64'), SUBSCRIPTION_CREDENTIALS_KEY_VERSION: '1',
    PAYOUT_FINGERPRINT_KEY: crypto.randomBytes(32).toString('hex'),
  });
  realFetch = global.fetch;
  fakePaystack.install(realFetch);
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
  ['GET', '/api/settings/confirm'], ['POST', '/api/settings/confirm/code'], ['POST', '/api/settings/confirm'], ['PUT', '/api/settings/legal-name'],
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

const pendingLink = async (u) => {
  sentEmails.length = 0;
  const res = await api(u, 'POST', '/api/settings/email/change', { newEmail: `thief-${uid()}@example.com`, password: PASSWORD });
  assert.equal(res.status, 202, res.text);
  return new URL(sentEmails.find((e) => e.kind === 'change').link).searchParams.get('token');
};
const linkIsDead = async (u, token, why) => {
  assert.match((await api(null, 'GET', `/verify-email-change?token=${token}`)).text, /Invalid link/, why);
  assert.equal((await reload(u)).email, u.email, why);
};

it('email change: the pending link dies when the account is secured (password reset or change, sign-out of others, suspension, Google claim)', async () => {
  const crypto2 = require('crypto');
  const reset = await makeUser();
  const t1 = await pendingLink(reset);
  const resetToken = crypto2.randomBytes(32).toString('hex');
  await db.query(`INSERT INTO password_reset_tokens(token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '30 minutes')`,
    [crypto2.createHash('sha256').update(resetToken).digest('hex'), reset.id]);
  const done = await api(null, 'POST', '/api/auth/password-reset/complete', { token: resetToken, password: 'the owner takes it back' });
  assert.equal(done.status, 200, done.text);
  await linkIsDead(reset, t1, 'password reset');

  const changed = await makeUser();
  const t2 = await pendingLink(changed);
  const next = 'a brand new long password';
  assert.equal((await api(changed, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: next, confirmPassword: next })).status, 200);
  await linkIsDead(changed, t2, 'password change');

  const revoked = await makeUser();
  const t3 = await pendingLink(revoked);
  assert.equal((await api(revoked, 'POST', '/api/settings/sessions/revoke-others', {})).status, 200);
  await linkIsDead(revoked, t3, 'sign out of other devices');

  const suspended = await makeUser();
  const t4 = await pendingLink(suspended);
  await db.query(`UPDATE users SET account_status='suspended' WHERE id=$1`, [suspended.id]);
  await linkIsDead(suspended, t4, 'suspended account');

  const claimed = await makeUser();
  const t5 = await pendingLink(claimed);
  await db.query('UPDATE users SET email_verified=false WHERE id=$1', [claimed.id]);
  await require('../src/services/googleAuthService').findOrCreateGoogleUser({ subject: `sub-${uid()}`, email: claimed.email, firstName: 'Real', lastName: 'Owner' });
  await linkIsDead(claimed, t5, 'Google claim of an unverified account');
});

it('email change: once confirmed, every session ends and reset links sent to the old address stop working', async () => {
  const u = await makeUser();
  const signedIn = await api(null, 'POST', '/api/auth/login', { email: u.email, password: PASSWORD });
  assert.equal(signedIn.status, 200, signedIn.text);
  const laptop = signedIn.newToken;
  const resetToken = crypto.randomBytes(32).toString('hex');                 // a reset link mailed to the OLD address
  await db.query(`INSERT INTO password_reset_tokens(token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '30 minutes')`,
    [crypto.createHash('sha256').update(resetToken).digest('hex'), u.id]);
  const link = await pendingLink(u);
  const page = await api(null, 'GET', `/verify-email-change?token=${link}`);
  assert.match(page.text, /sign in again with your new email address/);
  assert.equal((await api(null, 'GET', '/api/auth/me', undefined, { token: laptop })).status, 401, 'other sessions ended');
  const old = await api(null, 'POST', '/api/auth/password-reset/complete', { token: resetToken, password: 'a sneaky new passphrase' });
  assert.equal(old.status, 400, 'the old-address reset link is dead');
});

// ---- Google-only accounts ---------------------------------------------------------------------------
it('Google-only accounts: shown as Google sign-in; email change needs a password; payout and legal name use an emailed code', async () => {
  const g = await makeUser({ password: null, google: true });
  const view = await api(g, 'GET', '/api/settings');
  assert.equal(view.body.signInMethod, 'google');
  assert.equal(view.body.hasPassword, false);
  assert.equal(view.body.confirmMethod, 'email_code');
  assert.equal((await api(g, 'GET', '/api/settings/confirm')).body.method, 'email_code');
  const email = await api(g, 'POST', '/api/settings/email/change', { newEmail: `g-${uid()}@example.com`, password: 'anything at all' });
  assert.equal(email.body.code, 'NO_PASSWORD');
  const payout = await api(g, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789' });
  assert.equal(payout.body.code, 'CONFIRM_REQUIRED', 'no grant, no save');
  const resolve = await api(g, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '0123456789' });
  assert.equal(resolve.status, 200, 'previewing the bank name needs no confirmation');
  const both = await makeUser({ google: true });
  assert.equal((await api(both, 'GET', '/api/settings')).body.signInMethod, 'both');
  assert.equal((await api(both, 'GET', '/api/settings/confirm')).body.method, 'password', 'password and Google: asked for the password');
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
    payout: ['data-withdraw-window', 'data-withdraw-account-open', "You haven't added a bank account yet.", 'Saved account'],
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
    const others = Object.entries(expect).filter(([k]) => k !== key).flatMap(([, parts]) => parts.filter((p) => p.startsWith('data-dialog') || p === 'data-withdraw-window'));
    for (const other of others) assert.ok(!page.text.includes(other), `${key} page must not carry ${other}`);
  }
  assert.equal((await api(pass, 'GET', '/home/settings/nope')).status, 404);
  assert.equal((await api(null, 'GET', '/home/settings/payout')).status, 302, 'signed out -> sign in');

  const google = await makeUser({ password: null, google: true });
  const sec = await api(google, 'GET', '/home/settings/security');
  assert.ok(!sec.text.includes('data-form="password"'), 'Google-only: no password form');
  assert.ok(sec.text.includes('Email me a link to add a password'));
  assert.ok(!(await api(google, 'GET', '/home/settings/contact')).text.includes('data-form="email"'));
  const gPayout = (await api(google, 'GET', '/home/settings/payout')).text;
  // The bank account is added in the Withdraw window: legal name (if missing) -> emailed code -> bank details.
  assert.ok(gPayout.includes('data-ww-view="confirm"') && gPayout.includes('data-ww-resend') && gPayout.includes('data-ww-view="legal"'),
    'payout section: the window with its emailed-code and legal-name steps');
  assert.ok(!gPayout.includes('data-dialog="payout"'), 'the old payout dialog is gone');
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

// Payout accounts, legal name, "Confirm it's you" and the review screen: test/payout-review.test.js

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
  // Listing details open in the details window over the landing page or Explore (?listing=<id>);
  // /subscriptions/<id> only redirects there.
  for (const [who, url] of [[null, '/'], [null, `/?listing=${listing.id}`], [null, '/api/subscriptions'], [null, `/api/subscriptions/${listing.id}`],
    [viewer, '/home/explore'], [viewer, `/home/explore?listing=${listing.id}`]]) {
    const res = await api(who, 'GET', url);
    assert.equal(res.status, 200, url);
    assert.ok(!res.text.replace(/\D/g, ' ').includes(digits) && !res.text.includes(phone), `phone in ${url}`);
  }
  assert.ok((await api(null, 'GET', `/api/subscriptions/${listing.id}`)).text.includes('Phone check plan'), 'the listing itself was returned');
});

it('the bank list comes from the server, cached (Paystack is not asked again)', async () => {
  const u = await makeUser();
  const first = await api(u, 'GET', '/api/wallet/banks');
  fakePaystack.state.calls.length = 0;
  const second = await api(u, 'GET', '/api/wallet/banks');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, second.body);
  assert.ok(first.body.some((b) => b.name === 'Access Bank'));
  assert.equal(fakePaystack.state.calls.filter((c) => c.path === '/bank').length, 0, 'the second request is served from the server cache');
  assert.ok(!first.body.some((b) => b.name === 'Closed Bank'), 'inactive banks are left out');
});

it('starting an email change is limited to 3 an hour per user', async () => {
  const u = await makeUser();
  const statuses = [];
  for (let i = 0; i < 4; i += 1) statuses.push((await api(u, 'POST', '/api/settings/email/change', { newEmail: `n${i}-${uid()}@example.com`, password: PASSWORD })).status);
  assert.deepEqual(statuses, [202, 202, 202, 429]);
  const { rows } = await db.query('SELECT count(*)::int n FROM email_change_requests WHERE user_id=$1 AND used_at IS NULL AND cancelled_at IS NULL', [u.id]);
  assert.equal(rows[0].n, 1, 'a new request replaces the open one');
});

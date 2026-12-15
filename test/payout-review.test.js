// design/WITHDRAWALS.md Parts 4B, 4C and 4D, through the real app: legal name, name matching, review
// flags (fingerprint), the admin "Payout account reviews" screen, "Confirm it's you" (password or emailed
// code, grants) and the 24h security cooldown. Part 14 "Legal name and payout review (Part 4D)" checklist.
// Runs against a THROWAWAY PostgreSQL database built from db/schema.sql (dropped afterwards); Flutterwave
// and email are faked; nothing leaves the machine.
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
const TEST_DB = `splitrush_payoutrev_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let bcrypt; let payout; let reauth; let withdrawals;

// ---- Fakes ----------------------------------------------------------------------------------------
const fakePaystack = require('./helpers/fakePaystack');
const BANK_NAMES = fakePaystack.state.names;
Object.assign(BANK_NAMES, {
  '0123456789': 'ADA OKAFOR', '1234509876': 'OKAFOR ADA N', '5555566666': 'TUNDE BAKARE', '1111111111': 'DOE JOHN CHUKWUEMEKA',
  '2222222222': 'JOHN DOE', '3333333333': 'MR MUSA BELLO ALHAJI', '4444444444': 'ADA OKAFOR VENTURES NIG', '7777777777': 'ADA OKAFOR',
});
// acct(name): a fresh account number the fake bank resolves to `name`, so tests never share accounts
// by accident (sharing one is itself a review flag).
const issued = new Set(Object.keys(BANK_NAMES));
function acct(name) {
  let n;
  do { n = String(crypto.randomInt(1000000000, 9999999999)); } while (issued.has(n));
  issued.add(n);
  BANK_NAMES[n] = name;
  return n;
}
let realFetch;
const codes = [];       // emailed "Confirm it's you" codes (captured from the fake email service)

async function api(user, method, url, body, { csrf = true, token, grant } = {}) {
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const session = token || (user && jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }));
  const cookies = [csrf ? `csrf_token=${csrfToken}` : null, session ? `token=${session}` : null, grant ? `reauth=${grant}` : null].filter(Boolean).join('; ');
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
  const setCookie = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  const grantCookie = setCookie.find((c) => c.startsWith('reauth=')) || null;
  const newGrant = grantCookie ? (grantCookie.match(/^reauth=([^;]*)/) || [])[1] : null;
  return { status: response.status, body: json, text, location: response.headers.get('location'), grantCookie, newGrant };
}

const uid = () => crypto.randomBytes(3).toString('hex');
const PASSWORD = 'correct horse battery';
async function makeUser({ first = 'Ada', last = 'Okafor', role = 'user', password = PASSWORD, google = false, legal = `${first} ${last}` } = {}) {
  const hash = password ? await bcrypt.hash(password, 4) : null;
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,username,full_name,first_name,last_name,role,email_verified,password_hash,legal_name)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8) RETURNING id, email, token_version`,
    [`${first.toLowerCase()}-${uid()}@example.com`, `${first.toLowerCase()}_${uid()}`, `${first} ${last}`, first, last, role, hash, legal]);
  await db.query('INSERT INTO wallets(user_id, available_balance) VALUES ($1, 2000000)', [u.id]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  if (google) await db.query(`INSERT INTO oauth_accounts(user_id,provider,provider_user_id) VALUES ($1,'google',$2)`, [u.id, `g-${uid()}`]);
  return u;
}
const reload = async (u) => ({ ...u, ...(await db.query('SELECT token_version FROM users WHERE id=$1', [u.id])).rows[0] });
// Payout accounts always confirm with an emailed code (WITHDRAWALS.md v2.0 §5); other purposes use the
// password. Earlier codes of this user are backdated so the 60-second gap and the hourly limit (tested
// on their own) don't block test setup.
const grantFor = async (u, purpose, password = PASSWORD) => {
  if (purpose === 'payout_account') {
    await db.query(`UPDATE reauth_codes SET created_at = created_at - interval '2 hours' WHERE user_id=$1`, [u.id]);
    const sent = await api(u, 'POST', '/api/settings/confirm/code', { purpose });
    assert.equal(sent.status, 200, `send code: ${sent.text}`);
    const res = await api(u, 'POST', '/api/settings/confirm', { purpose, code: codes.pop().code });
    assert.equal(res.status, 200, `confirm ${purpose}: ${res.text}`);
    return res.newGrant;
  }
  const res = await api(u, 'POST', '/api/settings/confirm', { purpose, password });
  assert.equal(res.status, 200, `confirm ${purpose}: ${res.text}`);
  return res.newGrant;
};
// The full confirm response for a payout account (emailed code), to check the grant cookie itself.
async function confirmPayout(u) {
  await db.query(`UPDATE reauth_codes SET created_at = created_at - interval '2 hours' WHERE user_id=$1`, [u.id]);
  await api(u, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' });
  return api(u, 'POST', '/api/settings/confirm', { purpose: 'payout_account', code: codes.pop().code });
}
// Every new account waits 24h (M6); tests that need a usable account end that wait here.
async function makeUsable(userId) {
  await db.query(`UPDATE withdrawal_accounts SET withdrawals_enabled_at = now() - interval '1 minute' WHERE user_id=$1 AND deactivated_at IS NULL`, [userId]);
  await payout.activateDue(userId);
}
async function savePayout(u, accountNumber, bankCode = '044') {
  const grant = await grantFor(u, 'payout_account');
  return api(u, 'POST', '/api/settings/payout-account', { bankCode, accountNumber }, { grant });
}
const rowsOf = async (userId) => (await db.query('SELECT * FROM withdrawal_accounts WHERE user_id=$1 ORDER BY created_at', [userId])).rows;
const activeRow = async (userId) => (await db.query('SELECT * FROM withdrawal_accounts WHERE user_id=$1 AND is_active', [userId])).rows[0];
const notes = async (userId, type) => (await db.query('SELECT message FROM notifications WHERE user_id=$1 AND type=$2 ORDER BY created_at', [userId, type])).rows.map((r) => r.message);
// A ₦6,000 withdrawal from Spending with a PIN (withdrawals always go to the active payout account).
const PIN = '2580';
async function withdraw(u) {
  await db.query('INSERT INTO withdrawal_pins(user_id, pin_hash) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING', [u.id, await bcrypt.hash(PIN, 4)]);
  return withdrawals.request({ id: u.id, role: u.role || 'user' }, { amount: 6000, source: 'spending', pin: PIN }, crypto.randomUUID());
}
const accountOf = async (w) => (await db.query('SELECT withdrawal_account_id FROM wallet_withdrawals WHERE id=$1', [w.id])).rows[0].withdrawal_account_id;

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${TEST_DB}`); } catch (error) {
    available = false; console.warn(`[payout-review] skipped: ${error.message}`); return;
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
  fakePaystack.install(realFetch);
  jwt = require('jsonwebtoken');
  bcrypt = require('bcryptjs');
  db = require('../src/config/database');
  pool = db.pool;
  withdrawals = require('../src/services/withdrawalService');
  payout = require('../src/services/payoutAccountService');
  reauth = require('../src/services/reauthService');
  const emailService = require('../src/services/emailService');
  emailService.isConfigured = () => true;
  emailService.sendConfirmationCode = async (to, name, code) => { codes.push({ to, code }); };
  emailService.sendSecurityAlert = async () => {};
  emailService.sendEmailChange = async () => {};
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

// ---- Part 4D: name matching -------------------------------------------------------------------------
it('matching uses the legal name; changing the display name has no effect', async () => {
  const u = await makeUser({ first: 'Ada', last: 'Okafor' });                   // legal name Ada Okafor
  await api(u, 'PATCH', '/api/settings/profile', { displayName: 'Tunde Bakare' });
  const preview = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '5555566666' });
  assert.equal(preview.body.nameMatched, false, 'TUNDE BAKARE does not match the legal name, whatever the display name says');
  assert.equal(preview.body.message,
    "The name on this bank account (TUNDE BAKARE) doesn't match the name on your SplitRush account (Ada Okafor). Our team will review it before you can withdraw to it. You can also add a different account in your own name.");
  const saved = await savePayout(u, acct('TUNDE BAKARE'));
  assert.equal(saved.status, 201);
  assert.equal(saved.body.account.status, 'pending_review');
  assert.deepEqual((await activeRow(u.id)).review_flags, ['name_mismatch']);
  const v = await makeUser({ first: 'Ada', last: 'Okafor' });
  await api(v, 'PATCH', '/api/settings/profile', { displayName: 'Someone Else' });
  assert.equal((await savePayout(v, acct('ADA OKAFOR'))).body.account.status, 'verified', 'a matching legal name verifies; the display name is ignored');
});

it('"John Doe" vs "DOE JOHN CHUKWUEMEKA" auto-verifies; "Johnny Doe" vs "JOHN DOE" goes to review; titles are ignored', async () => {
  const john = await makeUser({ first: 'John', last: 'Doe' });
  assert.equal((await savePayout(john, acct('DOE JOHN CHUKWUEMEKA'))).body.account.status, 'verified');
  const johnny = await makeUser({ first: 'Johnny', last: 'Doe' });
  const r = await savePayout(johnny, acct('JOHN DOE'));
  assert.equal(r.body.account.status, 'pending_review');
  const musa = await makeUser({ first: 'Musa', last: 'Bello', legal: 'Alhaji Musa Bello' });
  assert.equal((await savePayout(musa, acct('MR MUSA BELLO ALHAJI'))).body.account.status, 'verified', '"MR MUSA BELLO ALHAJI" matches "Alhaji Musa Bello"');
});

// ---- Part 4D: legal name ------------------------------------------------------------------------------
it('empty legal name: asked for it before a bank account; first set needs no confirmation, is audited, starts no cooldown', async () => {
  const u = await makeUser({ legal: null });
  assert.equal((await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '0123456789' })).body.code, 'LEGAL_NAME_REQUIRED');
  assert.equal((await savePayout(u, acct('ADA OKAFOR'))).body.code, 'LEGAL_NAME_REQUIRED');
  for (const bad of ['Ada', 'A', 'Ada 0kafor1', 'Ada <b>', 'x'.repeat(101)]) {
    assert.equal((await api(u, 'PUT', '/api/settings/legal-name', { legalName: bad })).status, 422, bad);
  }
  const set = await api(u, 'PUT', '/api/settings/legal-name', { legalName: "  Ada   O'Kafor " });
  assert.equal(set.status, 200);
  assert.equal(set.body.firstSet, true);
  const { rows: [row] } = await db.query('SELECT legal_name, withdrawals_blocked_until FROM users WHERE id=$1', [u.id]);
  assert.equal(row.legal_name, "Ada O'Kafor");
  assert.equal(row.withdrawals_blocked_until, null, 'no cooldown for the first set');
  assert.equal((await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='settings.legal_name.set'`, [u.id])).rowCount, 1);
  assert.equal((await notes(u.id, 'security_alert')).length, 0);
  assert.equal((await savePayout(u, acct('ADA OKAFOR'))).body.account.status, 'verified');
});

it('a legal-name change needs "Confirm it\'s you", is audited, alerts by email and starts the 24h cooldown; the grant is single-use', async () => {
  const u = await makeUser();
  assert.equal((await api(u, 'PUT', '/api/settings/legal-name', { legalName: 'Ada Nwosu' })).body.code, 'CONFIRM_REQUIRED');
  const wrongPurpose = await grantFor(u, 'payout_account');
  assert.equal((await api(u, 'PUT', '/api/settings/legal-name', { legalName: 'Ada Nwosu' }, { grant: wrongPurpose })).body.code, 'CONFIRM_REQUIRED', 'a payout grant can\'t change the name');
  const grant = await grantFor(u, 'legal_name');
  const changed = await api(u, 'PUT', '/api/settings/legal-name', { legalName: 'Ada Nwosu' }, { grant });
  assert.equal(changed.status, 200);
  assert.match(changed.body.message, /withdrawals are paused until/);
  assert.match(changed.grantCookie || '', /^reauth=;/, 'the used grant cookie is deleted');
  const { rows: [row] } = await db.query('SELECT legal_name, withdrawals_blocked_until FROM users WHERE id=$1', [u.id]);
  assert.equal(row.legal_name, 'Ada Nwosu');
  const hours = (new Date(row.withdrawals_blocked_until) - Date.now()) / 3600000;
  assert.ok(hours > 23.9 && hours < 24.01, `24h cooldown (${hours})`);
  assert.equal((await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='settings.legal_name.changed'`, [u.id])).rowCount, 1);
  const alerts = await notes(u.id, 'security_alert');
  assert.ok(alerts.some((m) => /legal name on your SplitRush account was changed\. For your protection, withdrawals are paused until/.test(m)), 'security alert (emailed by the notification job)');
  assert.equal((await api(u, 'PUT', '/api/settings/legal-name', { legalName: 'Ada Eze' }, { grant })).body.code, 'CONFIRM_REQUIRED', 'grant used once');
});

it('W14 = A: the legal name becomes read-only once a verified payout account exists', async () => {
  const u = await makeUser();
  assert.equal((await savePayout(u, acct('ADA OKAFOR'))).body.account.status, 'verified');
  const view = await api(u, 'GET', '/api/settings');
  assert.equal(view.body.legalNameLocked, true);
  const grant = await grantFor(u, 'legal_name');
  const res = await api(u, 'PUT', '/api/settings/legal-name', { legalName: 'Ada Nwosu' }, { grant });
  assert.equal(res.body.code, 'LEGAL_NAME_LOCKED');
  assert.equal(res.body.error, 'To change your legal name, contact support.');
  const page = (await api(u, 'GET', '/home/settings/profile')).text;
  assert.ok(page.includes('Legal name (used to verify your bank account)') && page.includes('To change your legal name, <a href="/contact?category=account_security">contact support</a>.'));
  assert.ok(!page.includes('data-dialog="legal-name"'));
});

it('the legal name is never shown publicly', async () => {
  const u = await makeUser({ first: 'Zainab', last: 'Quadri', legal: 'Zainab Folake Quadri' });
  await api(u, 'PATCH', '/api/settings/profile', { displayName: 'Zee Q' });
  const { rows: [service] } = await db.query(`INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed) VALUES ($1,$1,'active','approved',true) RETURNING id`, [`svc-${uid()}`]);
  const { rows: [l] } = await db.query(`INSERT INTO subscriptions(owner_id,service_id,title,plan_price,total_seats,status,approval_status,sharing_method)
     VALUES ($1,$2,'Legal check',300000,3,'active','approved','invitation') RETURNING id`, [u.id, service.id]);
  for (const url of ['/', `/subscriptions/${l.id}`, '/api/subscriptions', `/api/subscriptions/${l.id}`]) {
    assert.ok(!(await api(null, 'GET', url)).text.includes('Folake'), url);
  }
});

// ---- Part 4D: automatic review flags --------------------------------------------------------------------
it('the same bank account on two users sends the second to review; only a keyed fingerprint is stored and compared', async () => {
  const a = await makeUser();
  const b = await makeUser();
  const shared = acct('ADA OKAFOR');
  assert.equal((await savePayout(a, shared)).body.account.status, 'verified');
  const second = await savePayout(b, shared);
  assert.equal(second.body.account.status, 'pending_review');
  assert.equal(second.body.message, 'This account needs a quick review before you can withdraw to it.', 'neutral message: the rule is not revealed');
  const rowB = await activeRow(b.id);
  assert.deepEqual(rowB.review_flags, ['shared_account']);
  assert.match(rowB.account_fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(rowB.account_fingerprint, (await activeRow(a.id)).account_fingerprint);
  assert.equal(rowB.account_fingerprint, crypto.createHmac('sha256', process.env.PAYOUT_FINGERPRINT_KEY).update(`044:${shared}`).digest('hex'));
  assert.equal(rowB.account_number, null, 'no raw number stored');
  const raw = JSON.stringify(await db.query('SELECT account_fingerprint, review_flags, account_last4, account_name FROM withdrawal_accounts').then((r) => r.rows));
  assert.ok(!raw.includes(shared));
});

it('an account added during the security cooldown goes to review', async () => {
  const u = await makeUser();
  const pw = await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: 'a whole new password', confirmPassword: 'a whole new password' });
  assert.equal(pw.status, 200);
  const fresh = await reload(u);
  const grant = await grantFor(fresh, 'payout_account', 'a whole new password');
  const saved = await api(fresh, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789' }, { grant });
  assert.equal(saved.body.account.status, 'pending_review');
  assert.deepEqual((await activeRow(u.id)).review_flags, ['security_cooldown']);
});

it('a business-looking bank name goes to review', async () => {
  const u = await makeUser();
  const saved = await savePayout(u, acct('ADA OKAFOR VENTURES NIG'));                                  // ADA OKAFOR VENTURES NIG
  assert.equal(saved.body.account.status, 'pending_review');
  assert.deepEqual((await activeRow(u.id)).review_flags, ['business_name']);
  const admins = await db.query(`SELECT 1 FROM notifications WHERE type='payout_account_review' AND data->>'payoutAccountId'=$1`, [(await activeRow(u.id)).id]);
  assert.equal(admins.rowCount, 0, 'no admins exist yet in this check, so nobody to alert');
});

// ---- Part 4D: admin review -------------------------------------------------------------------------------
it('admin approve: first account verified, usable 24h after it was added; user told; decision recorded', async () => {
  const adminA = await makeUser({ first: 'Admin', last: 'One', role: 'admin' });
  const u = await makeUser();
  await savePayout(u, acct('TUNDE BAKARE'));                                                // mismatch -> review
  const row = await activeRow(u.id);
  assert.ok((await db.query(`SELECT 1 FROM notifications WHERE user_id=$1 AND type='payout_account_review'`, [adminA.id])).rowCount >= 1, 'owner/admin alert');
  await assert.rejects(() => withdraw(u), (e) => e.code === 'PAYOUT_ACCOUNT_NOT_VERIFIED', 'pending review: no withdrawals');
  const res = await api(adminA, 'POST', `/api/admin/payout-accounts/${row.id}/review`, { decision: 'approve', note: 'Checked the bank app screenshot.' });
  assert.equal(res.status, 200);
  const after = await activeRow(u.id);
  assert.equal(after.status, 'verified');
  assert.equal(after.reviewed_by, adminA.id);
  assert.ok(after.reviewed_at);
  assert.equal(after.review_note, 'Checked the bank app screenshot.');
  await assert.rejects(() => withdraw(u), (e) => e.code === 'ACCOUNT_COOLING_OFF', 'still inside its 24h');
  assert.match((await notes(u.id, 'payout_account_reviewed'))[0], /^Your payout account has been approved .*You can use it from/);
  await makeUsable(u.id);
  assert.equal((await withdraw(u)).status, 'requested', 'usable once its 24h have passed');
  assert.equal((await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='payout_account.review_approve' AND entity_id=$2`, [adminA.id, row.id])).rowCount, 1);
});

it('every new account waits 24h; a change waits while the old account keeps working, then takes over; approval never restarts the clock', async () => {
  const adminA = await makeUser({ first: 'Admin', last: 'Two', role: 'admin' });
  const u = await makeUser();
  const first = await savePayout(u, acct('ADA OKAFOR'));
  assert.equal(first.body.result, 'added');
  assert.match(first.body.message, /^You'll be able to use this account from /);
  const old = await activeRow(u.id);
  const wait = (new Date(old.withdrawals_enabled_at) - new Date(old.created_at)) / 3600000;
  assert.ok(wait > 23.99 && wait < 24.01, `first account waits 24h too (${wait}h)`);
  await assert.rejects(() => withdraw(u), (e) => e.code === 'ACCOUNT_COOLING_OFF');
  await makeUsable(u.id);

  // A verified change waits; the old account stays active and receives withdrawals meanwhile.
  const verifiedChange = await savePayout(u, acct('ADA OKAFOR'), '058');
  assert.equal(verifiedChange.body.pendingChange.status, 'verified');
  assert.match(verifiedChange.body.message, /Your current account stays in use until then\.$/);
  assert.equal((await activeRow(u.id)).id, old.id, 'old account still active');
  // A newer change replaces the waiting one (one waiting replacement at a time).
  const newNumber = acct('TUNDE BAKARE');
  const change = await savePayout(u, newNumber, '058');                                       // mismatch -> waits for review
  assert.equal(change.body.result, 'review');
  assert.equal(change.body.pendingChange.status, 'pending_review');
  const waiting = (await rowsOf(u.id)).find((r) => r.status === 'pending_review');
  assert.equal(waiting.is_active, false);
  assert.equal(waiting.replaces_account_id, old.id);
  assert.ok((await rowsOf(u.id)).find((r) => r.status === 'verified' && r.deactivated_at && r.review_reason === 'Replaced by a newer account'));
  assert.equal((await api(u, 'GET', '/api/settings')).body.payoutChange.maskedNumber, `******${newNumber.slice(-4)}`);
  const meanwhile = await withdraw(u);
  assert.equal(meanwhile.status, 'requested', 'the old account still works');
  assert.equal(await accountOf(meanwhile), old.id, 'withdrawals go to the old account, never the waiting one');
  await db.query(`UPDATE wallet_withdrawals SET status='completed', bank_reference='TEST-REF' WHERE id=$1`, [meanwhile.id]);
  await db.query(`UPDATE withdrawal_accounts SET created_at = now() - interval '10 hours', withdrawals_enabled_at = now() + interval '14 hours' WHERE id=$1`, [waiting.id]);
  assert.equal((await api(adminA, 'POST', `/api/admin/payout-accounts/${waiting.id}/review`, { decision: 'approve' })).status, 200);
  let rows = await rowsOf(u.id);
  assert.equal(rows.find((r) => r.id === waiting.id).status, 'verified');
  assert.equal(rows.find((r) => r.id === waiting.id).is_active, false, 'approved, but still inside its 24h: not switched yet');
  assert.equal(rows.find((r) => r.id === old.id).is_active, true);
  const left = (new Date(rows.find((r) => r.id === waiting.id).withdrawals_enabled_at) - Date.now()) / 3600000;
  assert.ok(left > 13.9 && left < 14.1, `approval does not restart the 24h (${left}h left)`);
  // Switch-over once due (here: on read).
  await db.query(`UPDATE withdrawal_accounts SET withdrawals_enabled_at = now() - interval '1 minute' WHERE id=$1`, [waiting.id]);
  await api(u, 'GET', '/api/wallet/withdraw/status');
  rows = await rowsOf(u.id);
  assert.equal(rows.find((r) => r.id === waiting.id).is_active, true);
  assert.equal(rows.find((r) => r.id === old.id).is_active, false);
  assert.ok(rows.find((r) => r.id === old.id).deactivated_at, 'old account kept as history');
  assert.match((await notes(u.id, 'security_alert')).pop(), /is now the account your withdrawals are paid into/);
  const next = await withdraw(u);
  assert.equal(await accountOf(next), waiting.id);
});

it('admin reject: rejected and inactive, the previous verified account stays active, user told the reason', async () => {
  const adminA = await makeUser({ first: 'Admin', last: 'Three', role: 'admin' });
  const u = await makeUser();
  await savePayout(u, acct('ADA OKAFOR'));
  const old = await activeRow(u.id);
  await savePayout(u, acct('TUNDE BAKARE'), '058');
  const waiting = (await rowsOf(u.id)).find((r) => r.status === 'pending_review');
  assert.equal((await api(adminA, 'POST', `/api/admin/payout-accounts/${waiting.id}/review`, { decision: 'reject' })).status, 400, 'a reason is required');
  assert.equal((await api(adminA, 'POST', `/api/admin/payout-accounts/${waiting.id}/review`, { decision: 'reject', reason: 'Made up reason' })).status, 400, 'only listed reasons');
  const rej = await api(adminA, 'POST', `/api/admin/payout-accounts/${waiting.id}/review`, { decision: 'reject', reason: 'Account belongs to someone else', note: 'Different person' });
  assert.equal(rej.status, 200);
  const rows = await rowsOf(u.id);
  const r = rows.find((x) => x.id === waiting.id);
  assert.equal(r.status, 'rejected');
  assert.equal(r.is_active, false);
  assert.equal(r.review_reason, 'Account belongs to someone else');
  assert.equal(r.reviewed_by, adminA.id);
  assert.equal((await activeRow(u.id)).id, old.id, 'previous verified account remains active');
  const told = (await notes(u.id, 'payout_account_reviewed')).pop();
  assert.match(told, /was not approved: Account belongs to someone else\. Please add a bank account in your own name\./);
  await makeUsable(u.id);
  const after = await withdraw(u);
  assert.equal(await accountOf(after), old.id, 'a rejected account never receives withdrawals; the old one does');
  assert.equal((await db.query(`SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='payout_account.review_reject'`, [adminA.id])).rowCount, 1);

  // A first account that is rejected leaves no active account.
  const v = await makeUser();
  await savePayout(v, acct('TUNDE BAKARE'));
  const first = await activeRow(v.id);
  await api(adminA, 'POST', `/api/admin/payout-accounts/${first.id}/review`, { decision: 'reject', reason: "Account name doesn't match your SplitRush account" });
  assert.equal(await activeRow(v.id), undefined);
});

it('request info keeps the account in review and asks the user for a bank-app screenshot', async () => {
  const adminA = await makeUser({ first: 'Admin', last: 'Four', role: 'admin' });
  const u = await makeUser();
  await savePayout(u, acct('TUNDE BAKARE'));
  const row = await activeRow(u.id);
  assert.equal((await api(adminA, 'POST', `/api/admin/payout-accounts/${row.id}/review`, { decision: 'request_info', note: 'Unclear' })).status, 200);
  assert.equal((await activeRow(u.id)).status, 'pending_review');
  assert.match((await notes(u.id, 'payout_account_reviewed')).pop(), /contact support with a screenshot of your bank app showing the account name/);
});

it('only admins see or use the review screen; admins never review their own; numbers and emails are masked', async () => {
  const adminA = await makeUser({ first: 'Admin', last: 'Five', role: 'admin' });
  const adminB = await makeUser({ first: 'Admin', last: 'Six', role: 'admin' });
  const member = await makeUser({ first: 'Emeka', last: 'Nwosu' });
  await savePayout(member, acct('TUNDE BAKARE'));
  const row = await activeRow(member.id);
  const asMember = await api(member, 'GET', '/admin/payout-reviews');
  assert.ok([302, 403].includes(asMember.status), `member -> ${asMember.status}`);
  assert.ok(!asMember.text.includes('Payout account reviews</h'), 'no page content for members');
  assert.equal((await api(member, 'POST', `/api/admin/payout-accounts/${row.id}/review`, { decision: 'approve' })).status, 403);
  assert.equal((await api(null, 'POST', `/api/admin/payout-accounts/${row.id}/review`, { decision: 'approve' })).status, 401);
  assert.equal((await api(adminA, 'POST', `/api/admin/payout-accounts/${row.id}/review`, { decision: 'approve' }, { csrf: false })).status, 403, 'CSRF');
  const page = await api(adminA, 'GET', '/admin/payout-reviews');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes(`/api/admin/payout-accounts/${row.id}/review`));
  assert.ok(page.text.includes('Legal name: Emeka Nwosu') && page.text.includes('TUNDE BAKARE') && page.text.includes(`******${row.account_last4}`));
  assert.ok(page.text.includes('e***@example.com') && !page.text.includes(member.email), 'masked email');
  assert.ok(!/d{10}/.test(page.text.replace(/[0-9a-f-]{36}/g, '')), 'no full account number on the page');
  assert.ok(page.text.includes('Name doesn’t match legal name') && page.text.includes('First account'));
  await savePayout(adminA, acct('TUNDE BAKARE'));
  const own = await activeRow(adminA.id);
  assert.equal((await api(adminA, 'POST', `/api/admin/payout-accounts/${own.id}/review`, { decision: 'approve' })).body.code, 'SELF_REVIEW');
  assert.ok((await api(adminA, 'GET', '/admin/payout-reviews')).text.includes('Your own payout account: another admin must review it.'));
  assert.equal((await api(adminB, 'POST', `/api/admin/payout-accounts/${own.id}/review`, { decision: 'approve' })).status, 200);
  assert.ok((await api(adminA, 'GET', '/admin/money')).text.includes('href="/admin/payout-reviews"'), 'Payouts page links to the reviews');
});

// ---- Part 4C: "Confirm it's you" ----------------------------------------------------------------------
it('password users confirm with their password (e.g. legal name); wrong passwords limited to 5 per 15 minutes; a payout account always needs an emailed code', async () => {
  const u = await makeUser();
  assert.equal((await api(u, 'GET', '/api/settings/confirm')).body.method, 'password');
  const statuses = [];
  for (let i = 0; i < 6; i += 1) statuses.push((await api(u, 'POST', '/api/settings/confirm', { purpose: 'legal_name', password: `wrong-${i}` })).status);
  assert.deepEqual(statuses, [403, 403, 403, 403, 403, 429]);
  const v = await makeUser();
  assert.equal((await api(v, 'POST', '/api/settings/confirm', { purpose: 'payout_account', password: PASSWORD })).status, 403, 'the password alone is not enough for a payout account');
  codes.length = 0;
  const sent = await api(v, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' });
  assert.equal(sent.status, 200, 'password users get an emailed code for a payout account');
  assert.match(sent.body.message, /^We sent a 6-digit code to a\*\*\*@example\.com/);
  assert.equal(sent.body.resendAfterSeconds, 60);
  assert.equal(codes.pop().to, v.email);
  assert.equal((await api(v, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' })).body.code, 'CODE_TOO_SOON', 'Resend waits 60 seconds');
});

it('the grant cookie is HttpOnly, Secure, SameSite=Strict; bound to user and purpose; single-use; expires; ends at logout', async () => {
  const u = await makeUser();
  const res = await confirmPayout(u);
  assert.match(res.grantCookie, /HttpOnly/i);
  assert.match(res.grantCookie, /Secure/i);
  assert.match(res.grantCookie, /SameSite=Strict/i);
  assert.match(res.grantCookie, /Path=\/api/);
  assert.match(res.grantCookie, /Max-Age=600/);
  const grant = res.newGrant;
  const other = await makeUser();
  assert.equal((await api(other, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: acct('ADA OKAFOR') }, { grant })).body.code, 'CONFIRM_REQUIRED', 'bound to the user');
  assert.equal((await api(other, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: acct('ADA OKAFOR') }, { grant: 'f'.repeat(64) })).body.code, 'CONFIRM_REQUIRED', 'a made-up grant');
  assert.equal((await api(other, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: acct('ADA OKAFOR'), confirmed: true })).status, 400, 'a "confirmed" flag is refused');
  assert.equal((await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: acct('ADA OKAFOR') }, { grant })).status, 201);
  assert.equal((await api(u, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: acct('ADA OKAFOR') }, { grant })).body.code, 'CONFIRM_REQUIRED', 'single use');
  assert.equal((await db.query('SELECT count(*)::int n FROM reauth_grants WHERE token_hash=$1', [grant])).rows[0].n, 0, 'only a hash is stored');

  const e = await makeUser();
  const expiring = await grantFor(e, 'payout_account');
  await db.query(`UPDATE reauth_grants SET expires_at = now() - interval '1 second' WHERE user_id=$1 AND used_at IS NULL`, [e.id]);
  assert.equal((await api(e, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: acct('ADA OKAFOR') }, { grant: expiring })).body.code, 'CONFIRM_REQUIRED', 'expired after 10 minutes');

  const l = await makeUser();
  const beforeLogout = await grantFor(l, 'payout_account');
  const out = await api(l, 'POST', '/api/auth/logout', {}, { grant: beforeLogout });
  assert.match(out.grantCookie || '', /^reauth=;/, 'logout clears the cookie');
  await db.query('DELETE FROM revoked_sessions WHERE user_id=$1', [l.id]);       // as if signed in again: only the grant is tested here
  assert.equal((await api(l, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: acct('ADA OKAFOR') }, { grant: beforeLogout })).body.code, 'CONFIRM_REQUIRED', 'invalid after logout');

  const r = await makeUser();
  const beforeRevoke = await grantFor(r, 'payout_account');
  assert.equal((await api(r, 'POST', '/api/settings/sessions/revoke-others', {})).status, 200);
  const fresh = await reload(r);
  assert.equal((await api(fresh, 'POST', '/api/settings/payout-account', { bankCode: '058', accountNumber: acct('ADA OKAFOR') }, { grant: beforeRevoke })).body.code, 'CONFIRM_REQUIRED', 'signing out everywhere ends grants');
});

it('a payout_account grant covers one pin_set within its own 10 minutes, never more', async () => {
  const u = await makeUser();
  const grant = await grantFor(u, 'payout_account');
  assert.equal((await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789' }, { grant })).status, 201);
  const covered = await db.withTransaction((c) => reauth.consume(c, u.id, 'pin_set', grant));
  assert.deepEqual(covered, { purpose: 'pin_set', coveredBy: 'payout_account' });
  await assert.rejects(() => db.withTransaction((c) => reauth.consume(c, u.id, 'pin_set', grant)), (e) => e.code === 'CONFIRM_REQUIRED', 'once');
  await assert.rejects(() => db.withTransaction((c) => reauth.consume(c, u.id, 'pin_reset', grant)), (e) => e.code === 'CONFIRM_REQUIRED', 'not pin_reset');
  const late = await grantFor(u, 'payout_account');
  await db.query(`UPDATE reauth_grants SET expires_at = now() - interval '1 second' WHERE user_id=$1 AND used_at IS NULL`, [u.id]);
  await assert.rejects(() => db.withTransaction((c) => reauth.consume(c, u.id, 'pin_set', late)), (e) => e.code === 'CONFIRM_REQUIRED', 'only within the 10 minutes');
});

it('Google-only users confirm with an emailed code: hashed, 10 minutes, single use, 5 tries, 3 an hour, purpose-bound; full flow works', async () => {
  const g = await makeUser({ first: 'Ada', last: 'Okafor', password: null, google: true });
  assert.equal((await api(g, 'GET', '/api/settings/confirm')).body.method, 'email_code');
  codes.length = 0;
  const sent = await api(g, 'POST', '/api/settings/confirm/code', { purpose: 'legal_name' });
  assert.equal(sent.status, 200);
  const legalCode = codes.pop();
  assert.equal(legalCode.to, g.email);
  assert.match(legalCode.code, /^\d{6}$/);
  assert.ok(!sent.text.includes(legalCode.code), 'never returned');
  const stored = (await db.query('SELECT code_hash FROM reauth_codes WHERE user_id=$1', [g.id])).rows[0].code_hash;
  assert.notEqual(stored, legalCode.code, 'stored as a hash');
  assert.equal((await api(g, 'POST', '/api/settings/confirm', { purpose: 'payout_account', code: legalCode.code })).body.code, 'CODE_EXPIRED', 'a legal_name code can\'t confirm a payout account');

  // Five wrong tries end the code (a fresh user: wrong answers share the 5-per-15-minute limit).
  const g1 = await makeUser({ first: 'Ada', last: 'Okafor', password: null, google: true });
  await api(g1, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' });
  const payCode = codes.pop().code;
  const wrongs = [];
  for (let i = 0; i < 5; i += 1) wrongs.push((await api(g1, 'POST', '/api/settings/confirm', { purpose: 'payout_account', code: payCode === '000000' ? '111111' : '000000' })).body.code);
  assert.deepEqual(wrongs, ['WRONG_CODE', 'WRONG_CODE', 'WRONG_CODE', 'WRONG_CODE', 'WRONG_CODE']);
  const { rows: [spent] } = await db.query('SELECT attempts, used_at FROM reauth_codes WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [g1.id]);
  assert.equal(spent.attempts, 5);
  assert.ok(spent.used_at, 'the code is dead after 5 wrong tries');
  // The per-user wrong-attempt limit (5 per 15 min) has now been reached, so continue as a second Google user.
  const g2 = await makeUser({ first: 'Ada', last: 'Okafor', password: null, google: true });
  await api(g2, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' });
  const c1 = codes.pop().code;
  await db.query(`UPDATE reauth_codes SET expires_at = now() - interval '1 second' WHERE user_id=$1`, [g2.id]);
  assert.equal((await api(g2, 'POST', '/api/settings/confirm', { purpose: 'payout_account', code: c1 })).body.code, 'CODE_EXPIRED', 'expires after 10 minutes');
  assert.equal((await api(g2, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' })).body.code, 'CODE_TOO_SOON', '60 seconds between codes');
  await db.query(`UPDATE reauth_codes SET created_at = created_at - interval '2 minutes' WHERE user_id=$1`, [g2.id]);
  await api(g2, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' });
  const c2 = codes.pop().code;
  const ok = await api(g2, 'POST', '/api/settings/confirm', { purpose: 'payout_account', code: c2 });
  assert.equal(ok.status, 200);
  assert.equal((await api(g2, 'POST', '/api/settings/confirm', { purpose: 'payout_account', code: c2 })).body.code, 'CODE_EXPIRED', 'single use');
  const saved = await api(g2, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: acct('ADA OKAFOR') }, { grant: ok.newGrant });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.account.status, 'verified', 'Google-only user completes the flow with an email code');
  await db.query(`UPDATE reauth_codes SET created_at = created_at - interval '2 minutes' WHERE user_id=$1`, [g2.id]);
  assert.equal((await api(g2, 'POST', '/api/settings/confirm/code', { purpose: 'legal_name' })).status, 200, 'third code this hour');
  await db.query(`UPDATE reauth_codes SET created_at = created_at - interval '2 minutes' WHERE user_id=$1`, [g2.id]);
  assert.equal((await api(g2, 'POST', '/api/settings/confirm/code', { purpose: 'payout_account' })).body.code, 'RATE_LIMITED', 'no fourth code within the hour');
});

// ---- Part 4B: security cooldown --------------------------------------------------------------------------
it('password change, password reset and completed email change pause withdrawals for 24h; both cooldown and hold are enforced', async () => {
  const u = await makeUser();
  assert.equal((await savePayout(u, acct('ADA OKAFOR'))).body.account.status, 'verified');
  await makeUsable(u.id);
  await api(u, 'POST', '/api/settings/password', { currentPassword: PASSWORD, newPassword: 'another long password', confirmPassword: 'another long password' });
  await assert.rejects(() => withdraw(u), (e) => e.code === 'SECURITY_COOLDOWN' && /paused until/.test(e.message));
  assert.match((await notes(u.id, 'security_alert')).pop(), /For your protection, withdrawals are paused until/);
  await db.query('UPDATE users SET withdrawals_blocked_until = now() - interval \'1 minute\' WHERE id=$1', [u.id]);
  assert.equal((await withdraw(u)).status, 'requested', 'allowed once the cooldown is over');

  // Email change completed -> cooldown.
  const e = await makeUser();
  const emailService = require('../src/services/emailService');
  let link;
  emailService.sendEmailChange = async (to, url) => { link = url; };
  await api(e, 'POST', '/api/settings/email/change', { newEmail: `new-${uid()}@example.com`, password: PASSWORD });
  await api(null, 'GET', `/verify-email-change?token=${new URL(link).searchParams.get('token')}`);
  assert.ok((await db.query('SELECT withdrawals_blocked_until > now() AS on FROM users WHERE id=$1', [e.id])).rows[0].on);

  // Password reset -> cooldown (also covered by test/auth-email-flows.test.js).
  const r = await makeUser();
  const token = crypto.randomBytes(32).toString('hex');
  await db.query(`INSERT INTO password_reset_tokens(token_hash,user_id,expires_at) VALUES ($1,$2, now() + interval '30 minutes')`,
    [crypto.createHash('sha256').update(token).digest('hex'), r.id]);
  assert.equal((await api(null, 'POST', '/api/auth/password-reset/complete', { token, password: 'a reset password here' })).status, 200);
  assert.ok((await db.query('SELECT withdrawals_blocked_until > now() AS on FROM users WHERE id=$1', [r.id])).rows[0].on);

  // 24h wait AND cooldown: a new account during a cooldown fails on whichever comes first.
  const h = await makeUser();
  await savePayout(h, acct('ADA OKAFOR'));
  const fresh = await activeRow(h.id);
  await db.query('UPDATE users SET withdrawals_blocked_until = now() + interval \'1 hour\' WHERE id=$1', [h.id]);
  // The cooldown is checked before the account's 24h wait; both must pass.
  await assert.rejects(() => withdraw(h), (err) => err.code === 'SECURITY_COOLDOWN');
  await db.query('UPDATE users SET withdrawals_blocked_until = now() - interval \'1 minute\' WHERE id=$1', [h.id]);
  await assert.rejects(() => withdraw(h), (err) => err.code === 'ACCOUNT_COOLING_OFF');
  await db.query(`UPDATE withdrawal_accounts SET withdrawals_enabled_at = now() - interval '1 minute' WHERE id=$1`, [fresh.id]);
  assert.equal((await withdraw(h)).status, 'requested', 'allowed once both have passed');
});

// ---- Carried over from the Settings tests ----------------------------------------------------------------
it('the bank name comes from the bank; failures are blocked with our own message; responses never hold the full number', async () => {
  const u = await makeUser();
  const ok = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '0123456789' });
  assert.deepEqual(ok.body, { bankName: 'Access Bank', maskedNumber: '******6789', accountName: 'ADA OKAFOR', nameMatched: true, message: null });
  const failed = await api(u, 'POST', '/api/settings/payout-account/resolve', { bankCode: '044', accountNumber: '9999999999' });
  assert.equal(failed.status, 422);
  assert.ok(!failed.text.includes('Could not resolve account name'), "Paystack's own message never reaches the browser");
  const mine = acct('ADA OKAFOR');
  const saved = await savePayout(u, mine);
  assert.ok(!saved.text.includes(mine));
  const typedName = await api(u, 'POST', '/api/settings/payout-account', { bankCode: '044', accountNumber: '0123456789', accountName: 'ME' });
  assert.equal(typedName.status, 400, 'the account name can\'t come from the browser');
  assert.equal((await savePayout(u, mine)).body.code, 'SAME_PAYOUT_ACCOUNT');
});

it('payout accounts need no Paystack transfer recipient; a withdrawal is only a request (nothing is sent to Paystack)', async () => {
  const u = await makeUser();
  fakePaystack.state.calls.length = 0;
  await savePayout(u, acct('ADA OKAFOR'));
  const row = await activeRow(u.id);
  assert.equal(row.bank_provider, 'paystack', 'banks and names come from Paystack');
  assert.equal(row.recipient_code, null);
  await makeUsable(u.id);
  const w = await withdraw(u);
  assert.equal(w.status, 'requested');
  const paths = new Set(fakePaystack.state.calls.map((c) => c.path));
  assert.ok(paths.has('/bank/resolve'));
  assert.ok([...paths].every((p) => ['/bank', '/bank/resolve'].includes(p)), `only the bank list and the name lookup (${[...paths]})`);
});

it('saving payout accounts is refused when PAYOUT_FINGERPRINT_KEY is missing', async () => {
  const u = await makeUser();
  const key = process.env.PAYOUT_FINGERPRINT_KEY;
  delete process.env.PAYOUT_FINGERPRINT_KEY;
  try {
    const res = await savePayout(u, acct('ADA OKAFOR'));
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'FINGERPRINT_KEY_MISSING');
    assert.equal(await activeRow(u.id), undefined);
  } finally { process.env.PAYOUT_FINGERPRINT_KEY = key; }
});

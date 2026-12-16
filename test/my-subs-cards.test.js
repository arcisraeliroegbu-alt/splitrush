// My subs joined-seat cards: server-decided state (active / expired / waiting), access details only
// through the paying member's API call while the seat's period is running, renewal and support links.
// Runs the real Express app against a THROWAWAY PostgreSQL database built from db/schema.sql
// (dropped afterwards). Skipped automatically when no PostgreSQL server is reachable.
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
const TEST_DB = `splitrush_mysubs_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let wallet; let credentials;

async function api(user, method, url) {
  const csrf = crypto.randomBytes(24).toString('hex');
  const token = jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const response = await fetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      Accept: 'application/json', 'X-CSRF-Token': csrf, Cookie: `csrf_token=${csrf}; token=${token}`,
      'X-Forwarded-For': `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`,
    },
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: response.status, body, text };
}
// The HTML of one joined card on My subs.
function cardOf(html, membershipId) {
  const at = html.indexOf(`data-membership-id="${membershipId}"`);
  if (at < 0) return null;
  const start = html.lastIndexOf('<article', at);
  return html.slice(start, html.indexOf('</article>', at) + 10);
}
const attr = (card, name) => (card.match(new RegExp(`${name}="([^"]*)"`)) || [])[1];

const uid = () => crypto.randomBytes(3).toString('hex');
async function makeUser(label) {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,role,email_verified) VALUES ($1,$2,$3,'Tester','user',true) RETURNING id, token_version`,
    [`${label}-${uid()}@example.com`, `${label} Tester`, label]);
  await db.query('INSERT INTO wallets(user_id, available_balance) VALUES ($1, 2000000)', [u.id]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  return u;
}
let sharer;
async function makeListing(method, secret) {
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed,credential_sharing_allowed,invite_link_sharing_allowed,sharing_rules)
     VALUES ($1,$1,'active','approved',true,true,true,'One profile per member') RETURNING id`, [`svc-${uid()}`]);
  const { rows: [listing] } = await db.query(
    `INSERT INTO subscriptions(owner_id,service_id,title,plan_price,total_seats,status,approval_status,sharing_method,approval_mode,access_instructions)
     VALUES ($1,$2,'Family plan',300000,4,'active','approved',$3,'automatic','Use the profile with your initial') RETURNING id`, [sharer.id, service.id, method]);
  if (secret) {
    const e = credentials.encrypt(secret);
    await db.query(`INSERT INTO subscription_credentials(subscription_id,ciphertext,nonce,auth_tag,key_version,updated_by) VALUES ($1,$2,$3,$4,$5,$6)`,
      [listing.id, e.ciphertext, e.nonce, e.authTag, e.keyVersion, sharer.id]);
  }
  return listing.id;
}
async function joinSeat(listingId, joiner) {
  const paid = await wallet.payWithWallet(joiner.id, listingId, undefined, true, 'me@example.com');
  return paid.membershipId;
}
// Moves a seat's period so that `elapsedDays` of its 30 days have passed (31+ = expired).
const agePeriod = (membershipId, elapsedDays) => db.query(
  `UPDATE memberships SET start_date = now() - ($2 || ' days')::interval, end_date = now() - ($2 || ' days')::interval + interval '30 days',
          delivered_at = now() - ($2 || ' days')::interval WHERE id=$1`, [membershipId, String(elapsedDays)]);

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[my-subs-cards] skipped: ${error.message}`);
    return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await require('./support/adminSessions').trustTestAdmins(schema);
  await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'http://localhost',
    WALLET_CHECKOUT_ENABLED: 'true', RUN_JOBS: 'false',
    SUBSCRIPTION_CREDENTIALS_KEY: crypto.randomBytes(32).toString('base64'), SUBSCRIPTION_CREDENTIALS_KEY_VERSION: '1',
  });
  delete process.env.SUPPORT_WHATSAPP_NUMBER;
  delete process.env.SUPPORT_EMAIL;
  jwt = require('jsonwebtoken');
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
  credentials = require('../src/services/credentialService');
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  sharer = await makeUser('sharer');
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

const PASSWORD = 'Sup3r-Secret-Pass';
const USERNAME = 'family.login@example.com';
const LINK = 'https://example.com/join/INVITE-TOKEN-777';

test('an active login seat shows the countdown and period from the server, never the login details in the page', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('active');
  const listing = await makeListing('credentials', { username: USERNAME, password: PASSWORD, instructions: 'Profile 3' });
  const id = await joinSeat(listing, joiner);
  await agePeriod(id, 15);
  const page = await api(joiner, 'GET', '/home/subs');
  assert.equal(page.status, 200);
  const card = cardOf(page.text, id);
  assert.ok(card, 'the card is on the page');
  assert.equal(attr(card, 'data-state'), 'active');
  assert.equal(attr(card, 'data-method'), 'credentials');
  assert.match(card, /data-reveal-login/);
  assert.match(card, /(49|50|51)% elapsed/, 'about half of the 30 days has elapsed');
  assert.match(card, /1[45]d \d+h left/);
  assert.match(card, /30-day period/);
  assert.match(card, /Use the profile with your initial/, 'public host instructions are in the notes');
  assert.ok(!page.text.includes(PASSWORD) && !page.text.includes(USERNAME) && !page.text.includes('Profile 3'), 'no secret in the HTML');
  const access = await api(joiner, 'GET', `/api/memberships/${id}/credentials`);
  assert.equal(access.status, 200);
  assert.deepEqual(access.body, { method: 'credentials', username: USERNAME, password: PASSWORD, instructions: 'Profile 3' });
});

test('once the end date passes the card is expired and locked, even before the expiry job runs, and the API refuses', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('expired');
  const listing = await makeListing('credentials', { username: USERNAME, password: PASSWORD });
  const id = await joinSeat(listing, joiner);
  await agePeriod(id, 31);                                           // status is still 'active'
  assert.equal((await db.query('SELECT status FROM memberships WHERE id=$1', [id])).rows[0].status, 'active');
  const page = await api(joiner, 'GET', '/home/subs');
  const card = cardOf(page.text, id);
  assert.equal(attr(card, 'data-state'), 'expired');
  assert.match(card, /Subscription expired — credentials locked/);
  assert.match(card, /100% elapsed/);
  assert.ok(!/data-reveal-login|data-open-link|data-copy-link/.test(card), 'no access controls');
  assert.match(card, new RegExp(`href="/home/subs/${id}\\?renew=1"`), 'renew uses the existing renewal flow');
  // No WhatsApp number and no SUPPORT_EMAIL: Support goes to the Contact page (no invented address).
  assert.match(card, /href="\/contact\?category=subscription_access"/, 'support falls back to the contact page');
  assert.doesNotMatch(card, /mailto:/);
  assert.match(attr(card, 'data-tabs'), /renewal/);
  assert.ok(!page.text.includes(PASSWORD) && !page.text.includes(USERNAME));
  const access = await api(joiner, 'GET', `/api/memberships/${id}/credentials`);
  assert.equal(access.status, 404, 'expired seats get no access details from a direct request');
});

test('invite-link seats: open/copy controls while active, link only from the API, locked after expiry', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('link');
  const listing = await makeListing('invite_link', { inviteLink: LINK });
  const id = await joinSeat(listing, joiner);
  let page = await api(joiner, 'GET', '/home/subs');
  let card = cardOf(page.text, id);
  assert.equal(attr(card, 'data-state'), 'active');
  assert.equal(attr(card, 'data-method'), 'invite_link');
  assert.match(card, /data-open-link/);
  assert.match(card, /data-copy-link/);
  assert.ok(!/data-reveal-login/.test(card), 'no login controls for an invite-link seat');
  assert.ok(!page.text.includes(LINK), 'the link is not in the HTML');
  assert.equal((await api(joiner, 'GET', `/api/memberships/${id}/credentials`)).body.inviteLink, LINK);
  await agePeriod(id, 30);                                           // ends exactly now
  page = await api(joiner, 'GET', '/home/subs');
  card = cardOf(page.text, id);
  assert.equal(attr(card, 'data-state'), 'expired');
  assert.ok(!page.text.includes(LINK));
  assert.equal((await api(joiner, 'GET', `/api/memberships/${id}/credentials`)).status, 404);
});

test('nobody else can see or fetch a seat: other users get no card and no access details', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('owner-of-seat');
  const stranger = await makeUser('stranger');
  const listing = await makeListing('credentials', { username: USERNAME, password: PASSWORD });
  const id = await joinSeat(listing, joiner);
  const page = await api(stranger, 'GET', '/home/subs');
  assert.equal(cardOf(page.text, id), null);
  assert.equal((await api(stranger, 'GET', `/api/memberships/${id}/credentials`)).status, 404);
  assert.equal((await api(sharer, 'GET', `/api/memberships/${id}/credentials`)).status, 404, 'not even the host, through the member endpoint');
  assert.equal((await api(stranger, 'GET', `/api/memberships/${crypto.randomUUID()}/credentials`)).status, 404);
});

test('invited seats show where the invite went; unpaid-for-delivery seats show waiting; support uses WhatsApp when set', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('invited');
  const listing = await makeListing('invitation');
  const waitingId = await joinSeat(listing, joiner);
  let page = await api(joiner, 'GET', '/home/subs');
  let card = cardOf(page.text, waitingId);
  assert.equal(attr(card, 'data-state'), 'waiting');
  assert.match(card, /must send the invite/);
  await db.query(`UPDATE memberships SET status='active', delivered_at=now(), start_date=now(), end_date=now()+interval '30 days' WHERE id=$1`, [waitingId]);
  page = await api(joiner, 'GET', '/home/subs');
  card = cardOf(page.text, waitingId);
  assert.equal(attr(card, 'data-state'), 'active');
  assert.match(card, /Invite sent to <strong>me@example\.com<\/strong>/);
  await agePeriod(waitingId, 40);
  process.env.SUPPORT_WHATSAPP_NUMBER = '+234 801 234 5678';
  try {
    page = await api(joiner, 'GET', '/home/subs');
    card = cardOf(page.text, waitingId);
    assert.match(card, /Subscription expired — access ended/);
    assert.match(card, /href="https:\/\/wa\.me\/2348012345678\?text=/);
  } finally { delete process.env.SUPPORT_WHATSAPP_NUMBER; }
});

test('an expired seat on a listing that is no longer live offers no renewal', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('closed-listing');
  const listing = await makeListing('credentials', { username: USERNAME, password: PASSWORD });
  const id = await joinSeat(listing, joiner);
  await agePeriod(id, 35);
  await db.query(`UPDATE subscriptions SET status='closed' WHERE id=$1`, [listing]);
  const card = cardOf((await api(joiner, 'GET', '/home/subs')).text, id);
  assert.ok(!card.includes('?renew=1'));
  assert.match(card, /can't be renewed right now/);
});

test('an active card links straight to the report form; not when a problem is open, or when waiting or expired', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('reporter');
  const link = async (id) => new RegExp(`href="/home/subs/${id}\\?report=1"`).test(cardOf((await api(joiner, 'GET', '/home/subs')).text, id));
  const seat = await joinSeat(await makeListing('credentials', { username: 'u', password: 'p' }), joiner);
  assert.equal(await link(seat), true);
  await require('../src/services/membershipService').reportAccess(joiner.id, seat, { reason: 'login_wrong', description: 'It does not work' });
  assert.equal(await link(seat), false, 'already reported');
  const waiting = await joinSeat(await makeListing('invitation'), joiner);
  assert.equal(await link(waiting), false, 'nothing delivered yet');
  const expired = await joinSeat(await makeListing('credentials', { username: 'u', password: 'p' }), joiner);
  await agePeriod(expired, 31);
  assert.equal(await link(expired), false);
});

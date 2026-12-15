// "DM Vendor" (owner decisions 2026-12-12): a WhatsApp link on the joiner's subscription page, built on the
// server from the host's registered phone, only for the paying member of a LIVE seat on an offer whose host
// switched it on. Official Store seats get SplitRush support instead (SUPPORT_WHATSAPP_NUMBER), if set.
// The phone number itself never leaves the server. Runs the real app against a THROWAWAY PostgreSQL database
// built from db/schema.sql (dropped afterwards); skipped when no PostgreSQL server is reachable.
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
const TEST_DB = `splitrush_dm_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let wallet;

async function api(user, method, url, body) {
  const csrf = crypto.randomBytes(24).toString('hex');
  const headers = {
    Accept: 'application/json', 'X-CSRF-Token': csrf,
    'X-Forwarded-For': `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`,
    Cookie: `csrf_token=${csrf}`,
  };
  if (user) {
    const token = jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    headers.Cookie += `; token=${token}`;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${url}`, { method, redirect: 'manual', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, body: json, text };
}

const uid = () => crypto.randomBytes(3).toString('hex');
async function makeUser(label, phone = null) {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,role,email_verified,phone) VALUES ($1,$2,$3,'Tester','user',true,$4) RETURNING id, token_version`,
    [`${label}-${uid()}@example.com`, `${label} Tester`, label, phone === PHONE ? newPhone() : phone]);
  u.phone = phone === PHONE ? (await db.query('SELECT phone FROM users WHERE id=$1', [u.id])).rows[0].phone : phone;
  await db.query('INSERT INTO wallets(user_id, available_balance) VALUES ($1, 2000000)', [u.id]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  return u;
}
async function makeListing(ownerId, { whatsapp = false, official = false } = {}) {
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed,credential_sharing_allowed,invite_link_sharing_allowed,sharing_rules)
     VALUES ($1,$1,'active','approved',true,true,true,'One profile per member') RETURNING id`, [`svc-${uid()}`]);
  const { rows: [listing] } = await db.query(
    `INSERT INTO subscriptions(owner_id,ownership_type,service_id,title,plan_price,total_seats,status,approval_status,sharing_method,approval_mode,member_whatsapp_enabled)
     VALUES ($1,$2,$3,'Family plan',300000,4,'active','approved','invitation','automatic',$4) RETURNING id`,
    [official ? null : ownerId, official ? 'official' : 'member', service.id, whatsapp]);
  return listing.id;
}
const join = async (listingId, joiner) => (await wallet.payWithWallet(joiner.id, listingId, undefined, true, 'me@example.com')).membershipId;
const detail = async (user, membershipId) => api(user, 'GET', `/api/memberships/${membershipId}`);
// Phones are unique per user: PHONE means "a fresh valid number in local form, with spaces".
const PHONE = Symbol('valid phone');
const newPhone = () => `0803 ${String(crypto.randomInt(1e7)).padStart(7, '0')}`;
const digitsOf = (phone) => `234${phone.replace(/\s/g, '').slice(1)}`;
const MESSAGE = 'Hello, I joined your subscription on SplitRush and would like to discuss something with you.';

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[dm-vendor] skipped: ${error.message}`);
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
  });
  delete process.env.SUPPORT_WHATSAPP_NUMBER;
  jwt = require('jsonwebtoken');
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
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

test('a paid member of a live seat on an opted-in offer gets a wa.me link in +234 form with the agreed message', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const host = await makeUser('host', PHONE);
  const joiner = await makeUser('joiner');
  const id = await join(await makeListing(host.id, { whatsapp: true }), joiner);
  const res = await detail(joiner, id);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.contact, { kind: 'host', label: 'DM Vendor', url: `https://wa.me/${digitsOf(host.phone)}?text=${encodeURIComponent(MESSAGE)}` });
  const local = host.phone.replace(/\s/g, '');
  assert.ok(!res.text.includes(local) && !res.text.includes(host.phone) && !res.text.includes(`+${digitsOf(host.phone)}`), 'the raw phone is not in the response');
  assert.ok(!('host_phone' in res.body.listing) && !('phone' in res.body.listing));
});

test('no link when the host did not opt in, has no valid phone, or the seat is over', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('joiner');
  const optedOut = await makeUser('host', PHONE);
  assert.equal((await detail(joiner, await join(await makeListing(optedOut.id), joiner))).body.contact, null, 'switch off');

  const badPhone = await makeUser('host', '12345');
  assert.equal((await detail(joiner, await join(await makeListing(badPhone.id, { whatsapp: true }), joiner))).body.contact, null, 'invalid phone');
  const noPhone = await makeUser('host');
  assert.equal((await detail(joiner, await join(await makeListing(noPhone.id, { whatsapp: true }), joiner))).body.contact, null, 'no phone');

  const host = await makeUser('host', PHONE);
  const ended = await join(await makeListing(host.id, { whatsapp: true }), joiner);
  await db.query(`UPDATE memberships SET start_date = now() - interval '40 days', end_date = now() - interval '10 days' WHERE id=$1`, [ended]);
  assert.equal((await detail(joiner, ended)).body.contact, null, 'end date passed');
  const refunded = await join(await makeListing(host.id, { whatsapp: true }), joiner);
  await db.query(`UPDATE memberships SET status='refunded' WHERE id=$1`, [refunded]);
  assert.equal((await detail(joiner, refunded)).body.contact, null, 'refunded seat');
});

test('other users cannot read the link; the phone never appears in public listing APIs', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const host = await makeUser('host', PHONE);
  const joiner = await makeUser('joiner');
  const stranger = await makeUser('stranger');
  const listing = await makeListing(host.id, { whatsapp: true });
  const id = await join(listing, joiner);
  assert.equal((await detail(stranger, id)).status, 404);
  assert.equal((await detail(host, id)).status, 404, 'not even the host, through the member endpoint');
  for (const url of [`/api/subscriptions/${listing}`, '/api/subscriptions', '/api/subscriptions?sort=newest']) {
    const res = await api(joiner, 'GET', url);
    assert.equal(res.status, 200, url);
    const local = host.phone.replace(/\s/g, '');
    assert.ok(!res.text.includes(digitsOf(host.phone)) && !res.text.includes(local.slice(1)) && !res.text.includes('wa.me'), `${url} carries no phone or link`);
  }
});

test('Official Store seats get SplitRush support, and nothing while SUPPORT_WHATSAPP_NUMBER is unset', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const joiner = await makeUser('joiner');
  const id = await join(await makeListing(null, { official: true }), joiner);
  assert.equal((await detail(joiner, id)).body.contact, null);
  process.env.SUPPORT_WHATSAPP_NUMBER = '+234 701 000 0000';
  try {
    const { contact } = (await detail(joiner, id)).body;
    assert.equal(contact.kind, 'support');
    assert.equal(contact.label, 'Message SplitRush');
    assert.ok(contact.url.startsWith('https://wa.me/2347010000000?text='));
  } finally { delete process.env.SUPPORT_WHATSAPP_NUMBER; }
});

test('PUT /api/subscriptions/:id/whatsapp: owner only, needs a valid phone to switch on, refuses closed offers', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const host = await makeUser('host', PHONE);
  const stranger = await makeUser('stranger', PHONE);
  const listing = await makeListing(host.id);
  const on = await api(host, 'PUT', `/api/subscriptions/${listing}/whatsapp`, { enabled: true });
  assert.equal(on.status, 200);
  assert.deepEqual(on.body, { id: listing, memberWhatsapp: true });
  assert.equal((await db.query('SELECT member_whatsapp_enabled FROM subscriptions WHERE id=$1', [listing])).rows[0].member_whatsapp_enabled, true);
  assert.equal((await api(stranger, 'PUT', `/api/subscriptions/${listing}/whatsapp`, { enabled: false })).status, 404);
  assert.equal((await api(null, 'PUT', `/api/subscriptions/${listing}/whatsapp`, { enabled: false })).status, 401);
  assert.equal((await api(host, 'PUT', `/api/subscriptions/${listing}/whatsapp`, { enabled: 'yes' })).status, 400);

  const noPhone = await makeUser('host');
  const other = await makeListing(noPhone.id);
  const refused = await api(noPhone, 'PUT', `/api/subscriptions/${other}/whatsapp`, { enabled: true });
  assert.equal(refused.status, 422);
  assert.equal(refused.body.code, 'PHONE_REQUIRED');
  assert.equal((await api(noPhone, 'PUT', `/api/subscriptions/${other}/whatsapp`, { enabled: false })).status, 200, 'switching off never needs a phone');

  await db.query(`UPDATE subscriptions SET status='closed' WHERE id=$1`, [listing]);
  assert.equal((await api(host, 'PUT', `/api/subscriptions/${listing}/whatsapp`, { enabled: false })).status, 409);
  const audit = await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action='listing.whatsapp' AND entity_id=$1`, [listing]);
  assert.equal(audit.rows[0].n, 1);
});

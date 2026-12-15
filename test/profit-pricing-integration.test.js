// End-to-end tests for the sharer flow, profit-share pricing, the three access methods, the
// Spending/Earnings wallet split and the admin controls. Runs the real Express app over HTTP
// against a THROWAWAY PostgreSQL database built from db/schema.sql (dropped afterwards).
// Skipped automatically when no PostgreSQL server is reachable.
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
const TEST_DB = `splitrush_pricing_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let wallet; let payouts; let refunds; let jwt;

// ---- HTTP helper: a signed session cookie + the double-submit CSRF token ---------------------------
async function api(user, method, url, body) {
  const csrf = crypto.randomBytes(24).toString('hex');
  const cookies = [`csrf_token=${csrf}`];
  if (user) cookies.push(`token=${jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
  const response = await fetch(`${base}${url}`, {
    method,
    // Each request looks like a different client, so the app's per-IP rate limit (120/min) doesn't throttle the suite.
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookies.join('; '), 'X-CSRF-Token': csrf,
      'X-Forwarded-For': `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, body: json, text };
}

// ---- Fixtures ----------------------------------------------------------------------------------------
const uid = () => crypto.randomBytes(3).toString('hex');
async function makeUser(label, role = 'user') {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,role,email_verified) VALUES ($1,$2,$3,'Tester',$4,true) RETURNING id, email, token_version`,
    [`${label}-${uid()}@example.com`, `${label} Tester`, label, role]);
  await db.query('INSERT INTO wallets(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
  return u;
}
async function makeSharer(tier = 'established') {
  const u = await makeUser('sharer');
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,$2,'verified')`, [u.id, tier]);
  return u;
}
async function makeService({ invitation = true, credentials = true, inviteLink = true } = {}) {
  const { rows: [s] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed,credential_sharing_allowed,invite_link_sharing_allowed)
     VALUES ($1,$1,'active','approved',$2,$3,$4) RETURNING id`, [`svc-${uid()}`, invitation, credentials, inviteLink]);
  return s.id;
}
async function makePlan(serviceId, { originalPrice = 230000, seats = 5, methods = ['invitation', 'credentials', 'invite_link'] } = {}) {
  const { rows: [p] } = await db.query(
    `INSERT INTO subscription_plans(service_id,name,billing_period,duration_days,max_member_seats,sharing_methods,original_price,region)
     VALUES ($1,$2,'monthly',30,$3,$4,$5,'Nigeria') RETURNING id`, [serviceId, `Plan ${uid()}`, seats, methods, originalPrice]);
  return p.id;
}
const approve = (listingId) => db.query(`UPDATE subscriptions SET status='active', approval_status='approved' WHERE id=$1`, [listingId]);
const walletOf = async (userId) => (await db.query('SELECT * FROM wallets WHERE user_id=$1', [userId])).rows[0];
const listingRow = async (id) => (await db.query('SELECT * FROM subscriptions WHERE id=$1', [id])).rows[0];
const createBody = (planId, extra = {}) => ({ planId, profitPercent: 25, approvalMode: 'automatic', sharingMethod: 'invitation', providerAttestation: true, ...extra });
async function joinWithWallet(listingId, inviteEmail) {
  const joiner = await makeUser('joiner');
  await db.query('UPDATE wallets SET available_balance=$2 WHERE user_id=$1', [joiner.id, 100000]);
  const result = await wallet.payWithWallet(joiner.id, listingId, undefined, true, inviteEmail);
  return { joiner, result };
}

// ---- Setup / teardown --------------------------------------------------------------------------------
test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[profit-pricing-integration] skipped: ${error.message}`);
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
    WALLET_CHECKOUT_ENABLED: 'true', PAYOUTS_ENABLED: 'true', RUN_JOBS: 'false',
    SUBSCRIPTION_CREDENTIALS_KEY: crypto.randomBytes(32).toString('base64'), SUBSCRIPTION_CREDENTIALS_KEY_VERSION: '1',
  });
  delete process.env.SUBSCRIPTION_CREDENTIALS_OLD_KEYS;
  jwt = require('jsonwebtoken');
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
  payouts = require('../src/services/payoutService');
  refunds = require('../src/services/refundService');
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

// ---- Pricing quote and listing creation ----------------------------------------------------------------
test('the pricing quote comes from the plan; 15%, 20% and 25% work, anything outside is refused', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const q25 = await api(sharer, 'GET', `/api/plans/${plan}/pricing?profitPercent=25`);
  assert.equal(q25.status, 200);
  assert.equal(q25.body.pricing.seatPrice, 57500);
  assert.equal(q25.body.pricing.netProfit, 51750);
  assert.equal(q25.body.pricing.totalIncome, 281750);
  assert.equal(q25.body.plan.maxMemberSeats, 5);
  assert.deepEqual(q25.body.plan.accessMethods.map((m) => m.id), ['invitation', 'credentials', 'invite_link']);
  assert.deepEqual(q25.body.limits, { minPercent: 15, maxPercent: 25, defaultPercent: 25 });
  assert.equal((await api(sharer, 'GET', `/api/plans/${plan}/pricing?profitPercent=15`)).body.pricing.seatPrice, 52900);
  assert.equal((await api(sharer, 'GET', `/api/plans/${plan}/pricing?profitPercent=20`)).body.pricing.seatPrice, 55200);
  assert.equal((await api(sharer, 'GET', `/api/plans/${plan}/pricing`)).body.pricing.profitPercent, 25, 'default profit');
  assert.equal((await api(sharer, 'GET', `/api/plans/${plan}/pricing?profitPercent=14.99`)).status, 422);
  assert.equal((await api(sharer, 'GET', `/api/plans/${plan}/pricing?profitPercent=26`)).status, 422);
  assert.equal((await api(null, 'GET', `/api/plans/${plan}/pricing`)).status, 401, 'signed-in users only');
  const unpriced = await makePlan(await makeService(), { originalPrice: null });
  const missing = await api(sharer, 'GET', `/api/plans/${unpriced}/pricing`);
  assert.equal(missing.status, 422);
  assert.match(missing.body.error || missing.text, /original price/i);
});

test('a sharer creates a listing with each access method; the server stores the calculated pricing', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const DETAILS = { credentials: { username: 'family@example.com', password: 'Pw-123456' }, invite_link: { inviteLink: 'https://example.com/join/x' } };
  for (const method of ['invitation', 'credentials', 'invite_link']) {
    const res = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { sharingMethod: method, profitPercent: 20, ...(DETAILS[method] ? { accessDetails: DETAILS[method] } : {}) }));
    assert.equal(res.status, 201, `${method}: ${res.text}`);
    const row = await listingRow(res.body.id);
    assert.equal(row.sharing_method, method);
    assert.equal(row.pricing_model, 'profit_share');
    assert.equal(row.status, 'pending_review', 'new listings go to review');
    assert.equal(row.profit_bps, 2000);
    assert.equal(row.plan_price, 55200);
    assert.equal(row.total_seats, 5, 'all of the plan\'s member seats');
    assert.equal(row.sellable_seats, 5);
    assert.equal(row.original_cost, 230000);
    assert.equal(row.selling_price, 276000);
    assert.equal(row.gross_profit, 46000);
    assert.equal(row.profit_fee_per_seat, 920);
    assert.equal(row.profit_fee_total, 4600);
    assert.equal(row.net_profit, 41400);
    assert.equal(row.pricing_review_required, false);
  }
});

test('the browser cannot send prices or seats, or go outside the profit limits', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const before = (await db.query('SELECT count(*)::int n FROM subscriptions WHERE owner_id=$1', [sharer.id])).rows[0].n;
  for (const extra of [{ planPrice: 100 }, { totalSeats: 1 }, { originalPrice: 1 }, { serviceId: crypto.randomUUID() }]) {
    const res = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, extra));
    assert.equal(res.status, 400, `${Object.keys(extra)[0]} is refused`);
  }
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { profitPercent: 30 }))).status, 422);
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { profitPercent: 10 }))).status, 422);
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { providerAttestation: false }))).status, 400);
  const after = (await db.query('SELECT count(*)::int n FROM subscriptions WHERE owner_id=$1', [sharer.id])).rows[0].n;
  assert.equal(after, before, 'nothing was created');
});

test('unsupported access methods and unpriced plans are refused', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const noLinks = await makePlan(await makeService({ inviteLink: false }));
  assert.ok([409, 422].includes((await api(sharer, 'POST', '/api/subscriptions', createBody(noLinks, { sharingMethod: 'invite_link' }))).status),
    'service has no invite-link approval');
  const inviteOnlyPlan = await makePlan(await makeService(), { methods: ['invitation'] });
  assert.ok([409, 422].includes((await api(sharer, 'POST', '/api/subscriptions', createBody(inviteOnlyPlan, { sharingMethod: 'credentials' }))).status),
    'plan does not allow passwords');
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(inviteOnlyPlan, { sharingMethod: 'email' }))).status, 400);
  const unpriced = await makePlan(await makeService(), { originalPrice: null });
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(unpriced))).status, 422);
});

test('new (and restricted) sharers run at most 5 offers at a time, of any plan size; established ones have no limit', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const service = await makeService();
  const big = await makePlan(service, { seats: 5 });
  const small = await makePlan(service, { seats: 2, originalPrice: 300000 });
  const open5 = async (who) => {
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await api(who, 'POST', '/api/subscriptions', createBody(i % 2 ? small : big));
      assert.equal(r.status, 201, r.text);
      ids.push(r.body.id);
    }
    return ids;
  };
  for (const tier of ['new', 'restricted']) {
    const sharer = await makeSharer(tier);
    await open5(sharer);
    const sixth = await api(sharer, 'POST', '/api/subscriptions', createBody(small));
    assert.equal(sixth.status, 422, `${tier}: a 6th open offer is refused (even while the others are in review)`);
    assert.equal(sixth.body.code, 'LISTING_CAP');
    assert.match(sixth.body.error, /up to 5 offers at a time/);
  }
  const established = await makeSharer('established');
  await open5(established);
  assert.equal((await api(established, 'POST', '/api/subscriptions', createBody(small))).status, 201, 'established: a 6th offer is fine');
  // Paused still counts (members may hold seats); rejected and closed free a slot.
  const sharer = await makeSharer('new');
  const ids = await open5(sharer);
  await db.query(`UPDATE subscriptions SET status='paused', approval_status='approved' WHERE id=$1`, [ids[0]]);
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(small))).status, 422);
  await db.query(`UPDATE subscriptions SET status='pending_review', approval_status='rejected' WHERE id=$1`, [ids[0]]);
  const afterReject = await api(sharer, 'POST', '/api/subscriptions', createBody(small));
  assert.equal(afterReject.status, 201, 'a rejected offer does not use up a slot');
  await db.query(`UPDATE subscriptions SET status='closed' WHERE id=$1`, [afterReject.body.id]);
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(big))).status, 201, 'a closed offer frees a slot');
  // Simultaneous requests for the last slot: only one gets through.
  const racer = await makeSharer('new');
  for (let i = 0; i < 4; i += 1) await api(racer, 'POST', '/api/subscriptions', createBody(small));
  const raced = await Promise.all([1, 2, 3].map(() => api(racer, 'POST', '/api/subscriptions', createBody(small))));
  assert.equal(raced.filter((r) => r.status === 201).length, 1);
});

test('admins can change the new-sharer offer limit (range-checked)', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const member = await makeUser('member');
  const sharer = await makeSharer('new');
  const plan = await makePlan(await makeService());
  try {
    assert.equal((await api(member, 'PATCH', '/api/admin/settings', { new_tier_listing_cap: 1 })).status, 403);
    for (const body of [{ new_tier_listing_cap: 0 }, { new_tier_listing_cap: 21 }, { new_tier_listing_cap: 2.5 }, { max_listings_per_sharer: 5 }]) {
      assert.equal((await api(adminUser, 'PATCH', '/api/admin/settings', body)).status, 422, JSON.stringify(body));
    }
    assert.equal((await api(adminUser, 'PATCH', '/api/admin/settings', { new_tier_listing_cap: 1 })).status, 200);
    assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(plan))).status, 201);
    const second = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
    assert.equal(second.status, 422);
    assert.match(second.body.error, /one offer at a time/);
  } finally {
    await api(adminUser, 'PATCH', '/api/admin/settings', { new_tier_listing_cap: 5 });
  }
});

test('the share page tells a new sharer at their offer limit before they start', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer('new');
  const plan = await makePlan(await makeService());
  const config = async (who = sharer) => {
    const page = await api(who, 'GET', '/home/share');
    assert.equal(page.status, 200);
    const raw = page.text.match(/data-share='([^']*)'/)[1].replace(/&#34;/g, '"').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'");
    return JSON.parse(raw).config;
  };
  assert.deepEqual([(await config()).listingAllowance, (await config()).listingCap], [5, 5]);
  await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  assert.equal((await config()).listingAllowance, 4);
  for (let i = 0; i < 4; i += 1) await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  assert.equal((await config()).listingAllowance, 0);
  const established = await config(await makeSharer('established'));
  assert.deepEqual([established.listingAllowance, established.listingCap], [null, null], 'established sharers have no limit');
});

test('settings page: admins only; every value is range-checked on the server', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const member = await makeUser('member');
  const page = await api(adminUser, 'GET', '/admin/settings');
  assert.equal(page.status, 200);
  for (const text of ['Offers at a time: new sharers', 'Lowest profit sharers can choose', 'Minimum withdrawal', 'random check']) assert.ok(page.text.includes(text), text);
  assert.ok(!page.text.includes('every sharer'), 'there is no limit for established sharers');
  const blocked = await fetch(`${base}/admin/settings`, { redirect: 'manual', headers: { Cookie: `token=${jwt.sign({ sub: member.id, tokenVersion: member.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256' })}` } });
  assert.equal(blocked.status, 302, 'members are sent away from the admin page');
  assert.equal((await api(member, 'PATCH', '/api/admin/settings', { min_payout: 100000 })).status, 403);
  const bad = [
    { made_up_setting: 1 },
    { profit_min_bps: 1400 }, { profit_max_bps: 2600 }, { profit_default_bps: 2000.5 },
    { new_tier_holdback_days: -1 }, { audit_sample_rate: 1.5 }, { min_payout: 500 },
    { profit_min_bps: 2200, profit_max_bps: 2000 },
    { min_listing_price: 20000000 },                       // above the highest seat price (₦100,000)
  ];
  for (const body of bad) assert.equal((await api(adminUser, 'PATCH', '/api/admin/settings', body)).status, 422, JSON.stringify(body));
  try {
    const ok = await api(adminUser, 'PATCH', '/api/admin/settings', { profit_default_bps: 2000, audit_sample_rate: 0.25 });
    assert.equal(ok.status, 200, ok.text);
    const sharer = await makeSharer();
    const q = await api(sharer, 'GET', `/api/plans/${await makePlan(await makeService())}/pricing`);
    assert.equal(q.body.limits.defaultPercent, 20, 'the share page starts at the new default');
    const after = (await api(adminUser, 'GET', '/admin/settings')).text;
    assert.ok(after.includes('value="25"'), 'the audit rate shows as 25%');
    assert.ok(after.includes('Last changed'), 'shows when a value was changed');
    const logged = (await db.query(`SELECT count(*)::int n FROM audit_logs WHERE action='setting.update' AND entity_id='audit_sample_rate'`)).rows[0].n;
    assert.ok(logged >= 1, 'every change is in the audit log');
  } finally {
    await api(adminUser, 'PATCH', '/api/admin/settings', { profit_default_bps: 2500, audit_sample_rate: 0.1 });
  }
});

test('SplitRush (Official Store) has no offer limit; admin accounts cannot sell as members', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const plan = await makePlan(await makeService());
  for (let i = 0; i < 8; i += 1) {
    const r = await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 25, sharingMethod: 'invitation' });
    assert.equal(r.status, 201, `official listing ${i + 1}: ${r.text}`);
  }
  const live = (await db.query(`SELECT count(*)::int n FROM subscriptions WHERE ownership_type='official' AND plan_id=$1 AND status='active'`, [plan])).rows[0].n;
  assert.equal(live, 8, '8 live Official Store offers at once (more than the new-sharer limit of 5)');
  // Admin accounts don't sell as members (agreed): the share flow refuses them, even when verified.
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [adminUser.id]);
  const asMember = await api(adminUser, 'POST', '/api/subscriptions', createBody(plan));
  assert.equal(asMember.status, 403);
  assert.equal(asMember.body.code, 'ADMIN_NOT_SHARER');
  assert.equal((await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 20, sharingMethod: 'invitation' })).status, 201);
});

// ---- Access details --------------------------------------------------------------------------------------
test('Official Store Password listings: login details are required at creation, stored encrypted, and the listing goes live', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const plan = await makePlan(await makeService());
  const isListed = async (id) => (await api(adminUser, 'GET', '/api/subscriptions?limit=100')).body.some((l) => l.id === id);
  // Without login details nothing is created (the listing would be hidden from everyone).
  const missing = await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 20, sharingMethod: 'credentials' });
  assert.equal(missing.status, 422);
  assert.equal(missing.body.code, 'ACCESS_DETAILS_REQUIRED');
  const password = `pw-${uid()} `;     // a trailing space is kept as typed
  const created = await api(adminUser, 'POST', '/api/admin/official-listings', {
    planId: plan, profitPercent: 20, sharingMethod: 'credentials',
    accessDetails: { username: 'store@example.com', password, instructions: 'Use profile 2' },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.accessDetailsSaved, true);
  assert.ok(!created.text.includes(password.trim()), 'the response never echoes the password');
  const stored = (await db.query('SELECT ciphertext FROM subscription_credentials WHERE subscription_id=$1', [created.body.id])).rows[0];
  assert.ok(stored && !stored.ciphertext.toString('latin1').includes('store@example.com'), 'saved encrypted');
  assert.ok(await isListed(created.body.id), 'shown to members straight away');
  // A paid member reads exactly what the admin typed.
  const { joiner, result } = await joinWithWallet(created.body.id);
  const read = await api(joiner, 'GET', `/api/memberships/${result.membershipId}/credentials`);
  assert.deepEqual(read.body, { method: 'credentials', username: 'store@example.com', password, instructions: 'Use profile 2' });
  // An admin can replace them later from Admin → Listings (the existing credentials endpoint).
  assert.equal((await api(adminUser, 'PUT', `/api/subscriptions/${created.body.id}/credentials`, { username: 'store@example.com', password: 'changed-pw' })).status, 200);
});

test('invite links: entered when sharing, stored encrypted, shown only to paid members once live', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const link = `https://example.com/join/LINK-${uid()}`;
  const count = async () => (await db.query('SELECT count(*)::int n FROM subscriptions WHERE owner_id=$1', [sharer.id])).rows[0].n;
  // The link is required for an invite-link offer, and must be https.
  const missing = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { sharingMethod: 'invite_link' }));
  assert.equal(missing.status, 422);
  assert.equal(missing.body.code, 'ACCESS_DETAILS_REQUIRED');
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { sharingMethod: 'invite_link', accessDetails: { inviteLink: 'http://example.com/x' } }))).status, 400, 'https only');
  assert.equal(await count(), 0, 'nothing was created');
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, {
    sharingMethod: 'invite_link', accessDetails: { inviteLink: link, username: 'ignored', password: 'ignored-secret' },
  }));
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.accessDetailsSaved, true);
  assert.ok(!created.text.includes(link), 'the response never echoes the link');
  const listingId = created.body.id;
  const stored = (await db.query('SELECT * FROM subscription_credentials WHERE subscription_id=$1', [listingId])).rows[0];
  assert.ok(stored, 'saved with the offer');
  assert.ok(!stored.ciphertext.toString('latin1').includes('example.com'), 'not stored as plain text');
  assert.equal(stored.key_version, 1);
  // Still in review: nobody can join or see it.
  await assert.rejects(() => joinWithWallet(listingId));
  await approve(listingId);
  // A paid member gets access instantly and reads the link; the password fields were not kept.
  const { joiner, result } = await joinWithWallet(listingId);
  assert.equal(result.membershipStatus, 'active', 'delivered instantly');
  const read = await api(joiner, 'GET', `/api/memberships/${result.membershipId}/credentials`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, { method: 'invite_link', inviteLink: link });
  const stranger = await makeUser('stranger');
  assert.equal((await api(stranger, 'GET', `/api/memberships/${result.membershipId}/credentials`)).status, 404, 'other users cannot read it');
  assert.equal((await api(sharer, 'GET', `/api/memberships/${result.membershipId}/credentials`)).status, 404);
  assert.equal((await api(stranger, 'PUT', `/api/subscriptions/${listingId}/credentials`, { inviteLink: link })).status, 404, 'only the owner can change it');
  // The sharer can still replace it later (existing flow on My shared plans).
  const newLink = `https://example.com/join/NEW-${uid()}`;
  assert.equal((await api(sharer, 'PUT', `/api/subscriptions/${listingId}/credentials`, { inviteLink: newLink })).status, 200);
  assert.equal((await api(joiner, 'GET', `/api/memberships/${result.membershipId}/credentials`)).body.inviteLink, newLink);
  const audits = (await db.query('SELECT count(*)::int n FROM credential_access_audit WHERE membership_id=$1', [result.membershipId])).rows[0].n;
  assert.equal(audits, 2, 'every view is logged');
  const leaked = (await db.query(`SELECT count(*)::int n FROM notifications WHERE message LIKE '%' || $1 || '%' OR message LIKE '%' || $2 || '%'`, [link, newLink])).rows[0].n;
  assert.equal(leaked, 0, 'notifications never contain the link');
});

test('passwords: entered when sharing, encrypted, never readable by unpaid or unrelated users or listing pages', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const password = `Pw-${uid()}-secret`;
  const onlyUser = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { sharingMethod: 'credentials', accessDetails: { username: 'family@example.com' } }));
  assert.equal(onlyUser.status, 422, 'needs both');
  assert.equal((await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { sharingMethod: 'credentials', accessDetails: { username: 'a', password: 'b', extra: 'x' } }))).status, 400, 'unknown fields are refused');
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, {
    sharingMethod: 'credentials', accessDetails: { username: 'family@example.com', password, instructions: 'Use profile 3', inviteLink: 'https://example.com/ignored' },
  }));
  assert.equal(created.status, 201, created.text);
  assert.ok(!created.text.includes(password) && !created.text.includes('family@example.com'), 'never echoed');
  const stored = (await db.query('SELECT ciphertext FROM subscription_credentials WHERE subscription_id=$1', [created.body.id])).rows[0];
  assert.ok(!stored.ciphertext.toString('latin1').includes(password));
  await approve(created.body.id);
  const unpaid = await makeUser('unpaid');
  const page = await api(unpaid, 'GET', `/api/subscriptions/${created.body.id}`);
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes(password) && !page.text.includes('family@example.com'), 'public listing never includes them');
  const { joiner, result } = await joinWithWallet(created.body.id);
  assert.equal((await api(unpaid, 'GET', `/api/memberships/${result.membershipId}/credentials`)).status, 404);
  const read = await api(joiner, 'GET', `/api/memberships/${result.membershipId}/credentials`);
  assert.deepEqual(read.body, { method: 'credentials', username: 'family@example.com', password, instructions: 'Use profile 3' }, 'the invite-link field was not kept');
});

test('invited offers carry no access details, even if some are sent', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { sharingMethod: 'invitation', accessDetails: { username: 'x@example.com', password: 'nope' } }));
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.accessDetailsSaved, false);
  assert.equal((await db.query('SELECT count(*)::int n FROM subscription_credentials WHERE subscription_id=$1', [created.body.id])).rows[0].n, 0);
});

// ---- Money: checkout split, partial sales, refunds, Earnings balance --------------------------------------
test('joiner pays seat + service fee from Spending; sharer earning = seat − profit fee; partial sales pay per seat', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  await approve(created.body.id);
  const a = await joinWithWallet(created.body.id, 'a@example.com');
  const b = await joinWithWallet(created.body.id, 'b@example.com');
  assert.equal((await walletOf(a.joiner.id)).available_balance, 100000 - 63200, 'joiner paid ₦632 from Spending');
  const pay = (await db.query('SELECT * FROM payments WHERE id=(SELECT payment_id FROM memberships WHERE id=$1)', [a.result.membershipId])).rows[0];
  assert.equal(pay.amount, 63200);
  assert.equal(pay.owner_earning, 56350);
  assert.equal(pay.platform_fee, 6850);
  const funds = (await db.query('SELECT * FROM protected_funds WHERE owner_id=$1', [sharer.id])).rows;
  assert.equal(funds.length, 2, 'only the 2 sold seats (of 5) earn anything');
  assert.ok(funds.every((f) => f.owner_amount === 56350 && f.platform_fee === 6850));
  const w = await walletOf(sharer.id);
  assert.equal(w.pending_balance, 2 * 56350, 'held until release');
  assert.equal(w.available_balance, 0);
  assert.equal(w.earnings_balance, 0);
});

test('a partial refund keeps the original sharer/platform ratio on what is left', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService());
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  await approve(created.body.id);
  const { joiner, result } = await joinWithWallet(created.body.id, 'r@example.com');
  const m = (await db.query('SELECT * FROM memberships WHERE id=$1', [result.membershipId])).rows[0];
  const r = await db.withTransaction((c) => refunds.createRefund(c, { paymentId: m.payment_id, membershipId: m.id, amount: 31600, reason: 'partial_service', status: 'approved', key: `test:${m.id}` }));
  const before = (await walletOf(joiner.id)).available_balance;
  await refunds.processRefund(r.id);
  assert.equal((await walletOf(joiner.id)).available_balance - before, 31600, 'refund credited to the joiner\'s Spending balance');
  const f = (await db.query('SELECT * FROM protected_funds WHERE membership_id=$1', [m.id])).rows[0];
  assert.equal(f.owner_amount, 28175, '31,600 left × 56,350/63,200');
  assert.equal(f.platform_fee, 31600 - 28175);
  assert.equal((await walletOf(sharer.id)).pending_balance, 28175);
});

test('released earnings go to the Earnings balance and are withdrawn only from it', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService(), { originalPrice: 2000000, seats: 2 });   // ₦20,000 → ₦12,500 seats
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  await approve(created.body.id);
  const joiner = await makeUser('rich');
  await db.query('UPDATE wallets SET available_balance=5000000 WHERE user_id=$1', [joiner.id]);
  const paid = await wallet.payWithWallet(joiner.id, created.body.id, undefined, true, 'rich@example.com');
  const m = (await db.query('SELECT * FROM memberships WHERE id=$1', [paid.membershipId])).rows[0];
  const earning = m && (await db.query('SELECT owner_amount FROM protected_funds WHERE membership_id=$1', [m.id])).rows[0].owner_amount;
  await db.query(`UPDATE memberships SET delivered_at=now()-interval '32 days', start_date=now()-interval '32 days', end_date=now()-interval '2 days 1 hour',
                         access_confirmed_at=now()-interval '31 days', confirmed_by='joiner', status='active' WHERE id=$1`, [m.id]);
  await db.query(`UPDATE protected_funds SET period_start=now()-interval '32 days', period_end=now()-interval '2 days 1 hour', release_eligible_at=now()-interval '1 hour' WHERE membership_id=$1`, [m.id]);
  await payouts.evaluateFundsRelease();
  const w = await walletOf(sharer.id);
  assert.equal(w.earnings_balance, earning, 'released to Earnings');
  assert.equal(w.available_balance, 0, 'Spending untouched');
  const tx = (await db.query(`SELECT balance_type FROM wallet_transactions WHERE user_id=$1 AND type='earning_available'`, [sharer.id])).rows;
  assert.deepEqual(tx.map((r) => r.balance_type), ['earnings']);
  const { rows: [acct] } = await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,created_at,updated_at,
                                     account_last4,status,is_active,withdrawals_enabled_at,bank_provider,recipient_code)
     VALUES ($1,'Test Bank','044','0123456789','Account Holder',true, now()-interval '100 hours', now()-interval '100 hours',
             '6789','verified',true, now()-interval '28 hours','paystack','RCP_test') RETURNING id`, [sharer.id]);
  assert.ok(acct);
  await db.query('INSERT INTO withdrawal_pins(user_id, pin_hash) VALUES ($1,$2)', [sharer.id, await require('bcryptjs').hash('2580', 4)]);
  const withdrawals = require('../src/services/withdrawalService');
  const ask = (source) => withdrawals.request({ id: sharer.id, role: 'user' }, { amount: 5000, source, pin: '2580' }, crypto.randomUUID());
  await assert.rejects(() => ask('spending'), /withdraw up to|balance|insufficient|enough/i,
    'Spending has nothing, so earnings cannot be withdrawn as Spending');
  const wd = await ask('earnings');
  assert.ok(wd);
  const after = await walletOf(sharer.id);
  assert.equal(after.earnings_balance, earning - 500000, 'taken from Earnings');
  assert.equal(after.available_balance, 0);
  const row = (await db.query('SELECT source, status FROM wallet_withdrawals WHERE user_id=$1', [sharer.id])).rows[0];
  assert.deepEqual(row, { source: 'earnings', status: 'requested' });
  // Earnings cannot pay for a seat: the joiner checkout only uses Spending.
  const otherPlan = await makePlan(await makeService());
  const other = await makeSharer();
  const otherListing = await api(other, 'POST', '/api/subscriptions', createBody(otherPlan));
  await approve(otherListing.body.id);
  await assert.rejects(() => wallet.payWithWallet(sharer.id, otherListing.body.id, undefined, true, 's@example.com'), /balance|insufficient|enough|fund/i);
});

// ---- Admin -------------------------------------------------------------------------------------------------
test('only admins create Official Store listings, priced by the same calculator', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const adminUser = await makeUser('admin', 'admin');
  const plan = await makePlan(await makeService());
  assert.equal((await api(sharer, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 25, sharingMethod: 'invitation' })).status, 403);
  assert.equal((await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 25, sharingMethod: 'invitation', planPrice: 100 })).status, 400,
    'admins cannot type a price either');
  const res = await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 25, sharingMethod: 'invitation' });
  assert.equal(res.status, 201, res.text);
  const row = await listingRow(res.body.id);
  assert.equal(row.ownership_type, 'official');
  assert.equal(row.owner_id, null);
  assert.equal(row.plan_price, 57500);
  assert.equal(row.pricing_model, 'profit_share');
  // A sharer cannot turn their own listing into an official one or publish it themselves.
  const own = await api(sharer, 'POST', '/api/subscriptions', createBody(plan, { ownershipType: 'official' }));
  assert.equal(own.status, 400);
  const mine = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  assert.equal((await api(sharer, 'PATCH', `/api/subscriptions/${mine.body.id}`, { status: 'active' })).status, 400);
  assert.equal((await api(sharer, 'PATCH', `/api/admin/listings/${mine.body.id}`, { status: 'active' })).status, 403);
});

test('plans: admins set the original price and allowed methods; methods must be approved for the service', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const sharer = await makeSharer();
  const service = await makeService({ inviteLink: false });
  const body = { serviceId: service, name: 'Family', billingPeriod: 'monthly', durationDays: 30, maxMemberSeats: 5, originalPrice: 230000, region: 'Nigeria' };
  assert.equal((await api(sharer, 'POST', '/api/admin/plans', { ...body, sharingMethods: ['invitation'] })).status, 403);
  assert.ok([409, 422].includes((await api(adminUser, 'POST', '/api/admin/plans', { ...body, sharingMethods: ['invite_link'] })).status),
    'invite links are not approved for this service');
  const ok = await api(adminUser, 'POST', '/api/admin/plans', { ...body, sharingMethods: ['invitation', 'credentials'] });
  assert.equal(ok.status, 201, ok.text);
  const plan = (await db.query('SELECT * FROM subscription_plans WHERE id=$1', [ok.body.id])).rows[0];
  assert.equal(plan.original_price, 230000);
  assert.equal(plan.region, 'Nigeria');
  assert.deepEqual(plan.sharing_methods, ['invitation', 'credentials']);
});

test('re-pricing: sharers change only the profit; legacy listings are re-priced by admins only', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const sharer = await makeSharer();
  const service = await makeService();
  const plan = await makePlan(service);
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  assert.equal((await api(sharer, 'PATCH', `/api/subscriptions/${created.body.id}`, { planPrice: 99900 })).status, 422);
  const repriced = await api(sharer, 'PATCH', `/api/subscriptions/${created.body.id}`, { profitPercent: 15 });
  assert.equal(repriced.status, 200, repriced.text);
  assert.equal((await listingRow(created.body.id)).plan_price, 52900);
  // A legacy listing (made before the new pricing) keeps its price until an admin re-prices it.
  const { rows: [legacy] } = await db.query(
    `INSERT INTO subscriptions(owner_id,service_id,plan_id,title,plan_price,total_seats,status,approval_status,sharing_method,pricing_review_required)
     VALUES ($1,$2,$3,'Old offer',70000,3,'active','approved','invitation',true) RETURNING id`, [sharer.id, service, plan]);
  assert.equal((await listingRow(legacy.id)).pricing_model, 'legacy');
  assert.equal((await api(sharer, 'PATCH', `/api/subscriptions/${legacy.id}`, { profitPercent: 20 })).status, 422, 'sharers cannot convert');
  const admin = await api(adminUser, 'PATCH', `/api/admin/listings/${legacy.id}`, { profitPercent: 20 });
  assert.equal(admin.status, 200, admin.text);
  const row = await listingRow(legacy.id);
  assert.equal(row.pricing_model, 'profit_share');
  assert.equal(row.plan_price, 55200);
  assert.equal(row.total_seats, 5);
  assert.equal(row.pricing_review_required, false);
  const logged = (await db.query(`SELECT count(*)::int n FROM audit_logs WHERE action='listing.reprice' AND entity_id=$1`, [legacy.id])).rows[0].n;
  assert.equal(logged, 1);
});

test('the access method can change only while no seat is held, and only to an approved method', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const sharer = await makeSharer();
  const plan = await makePlan(await makeService({ inviteLink: false }), { methods: ['invitation', 'credentials'] });
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  await approve(created.body.id);
  assert.ok([409, 422].includes((await api(adminUser, 'PATCH', `/api/admin/listings/${created.body.id}`, { sharingMethod: 'invite_link' })).status));
  assert.equal((await api(adminUser, 'PATCH', `/api/admin/listings/${created.body.id}`, { sharingMethod: 'credentials' })).status, 200);
  assert.equal((await listingRow(created.body.id)).sharing_method, 'credentials');
  assert.equal((await api(adminUser, 'PATCH', `/api/admin/listings/${created.body.id}`, { sharingMethod: 'invitation' })).status, 200);
  await joinWithWallet(created.body.id, 'm@example.com');
  assert.equal((await api(adminUser, 'PATCH', `/api/admin/listings/${created.body.id}`, { sharingMethod: 'credentials' })).status, 409,
    'paid members keep the method they paid for');
});

test('admins cannot publish an unapproved profit-share listing by editing its status', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const sharer = await makeSharer();
  const created = await api(sharer, 'POST', '/api/subscriptions', createBody(await makePlan(await makeService())));
  const res = await api(adminUser, 'PATCH', `/api/admin/listings/${created.body.id}`, { status: 'active' });
  assert.equal(res.status, 409);
  assert.equal((await listingRow(created.body.id)).status, 'pending_review');
});

// ---- Admin catalogue: Edit updates the same record, Delete only what nothing else uses --------------
test('admin edit: updating a plan or listing keeps the same record, and saved login details survive', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const plan = await makePlan(await makeService());
  const plansBefore = (await db.query('SELECT count(*)::int AS n FROM subscription_plans')).rows[0].n;
  const edited = await api(adminUser, 'PATCH', `/api/admin/plans/${plan}`, { name: 'Renamed plan', region: 'Ghana' });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.body.id, plan);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM subscription_plans')).rows[0].n, plansBefore, 'no duplicate');

  const password = `pw-${uid()}`;
  const created = await api(adminUser, 'POST', '/api/admin/official-listings', {
    planId: plan, profitPercent: 20, sharingMethod: 'credentials', accessDetails: { username: 'store@example.com', password } });
  assert.equal(created.status, 201, created.text);
  const before = (await db.query('SELECT ciphertext FROM subscription_credentials WHERE subscription_id=$1', [created.body.id])).rows[0];
  // What the admin form sends for an ordinary edit: no access details at all.
  const patched = await api(adminUser, 'PATCH', `/api/admin/listings/${created.body.id}`, { title: 'New title', description: 'Updated', isFeatured: true });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.body.id, created.body.id);
  const after = (await db.query('SELECT ciphertext FROM subscription_credentials WHERE subscription_id=$1', [created.body.id])).rows[0];
  assert.ok(after && Buffer.compare(Buffer.from(before.ciphertext), Buffer.from(after.ciphertext)) === 0, 'login details untouched');

  // The admin listings page never contains the saved details (summary, attributes or scripts).
  const page = await api(adminUser, 'GET', '/admin/listings');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('New title'));
  assert.ok(!page.text.includes(password) && !page.text.includes('store@example.com'), 'no saved login details in the page');
});

test('admin delete: categories, services and plans in use are refused; unused ones are removed', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const member = await makeUser('member');
  const category = await api(adminUser, 'POST', '/api/admin/categories', { name: `Cat ${uid()}` });
  assert.equal(category.status, 201, category.text);
  const service = await makeService();
  await db.query('UPDATE services SET category_id=$2 WHERE id=$1', [service, category.body.id]);
  const plan = await makePlan(service);

  assert.equal((await api(member, 'DELETE', `/api/admin/plans/${plan}`)).status, 403, 'admins only');
  const catInUse = await api(adminUser, 'DELETE', `/api/admin/categories/${category.body.id}`);
  assert.equal(catInUse.status, 409);
  assert.equal(catInUse.body.code, 'IN_USE');
  const svcInUse = await api(adminUser, 'DELETE', `/api/admin/services/${service}`);
  assert.equal(svcInUse.status, 409);
  assert.match(svcInUse.body.error, /1 plan/);

  // A plan with a listing stays; without one it goes.
  const listing = await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 20, sharingMethod: 'invitation' });
  assert.equal((await api(adminUser, 'DELETE', `/api/admin/plans/${plan}`)).status, 409);
  assert.equal((await api(adminUser, 'DELETE', `/api/admin/listings/${listing.body.id}`)).status, 200);
  assert.equal((await api(adminUser, 'DELETE', `/api/admin/plans/${plan}`)).status, 200);
  assert.equal((await api(adminUser, 'DELETE', `/api/admin/services/${service}`)).status, 200);
  assert.equal((await api(adminUser, 'DELETE', `/api/admin/categories/${category.body.id}`)).status, 200);
  assert.equal((await api(adminUser, 'DELETE', `/api/admin/categories/${category.body.id}`)).status, 404, 'a second click finds nothing');
  const audits = (await db.query(`SELECT action FROM audit_logs WHERE user_id=$1 AND action LIKE '%.delete'`, [adminUser.id])).rows.map((r) => r.action).sort();
  assert.deepEqual(audits, ['category.delete', 'listing.delete', 'plan.delete', 'service.delete']);
});

test('admin delete: official listings with any sale or member listings are never deleted', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const plan = await makePlan(await makeService());
  const sold = await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 20, sharingMethod: 'invitation' });
  await joinWithWallet(sold.body.id, 'joiner@example.com');
  const refused = await api(adminUser, 'DELETE', `/api/admin/listings/${sold.body.id}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'IN_USE');
  assert.ok(await listingRow(sold.body.id), 'still there with its history');

  const sharer = await makeSharer();
  const own = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
  assert.equal(own.status, 201, own.text);
  const memberListing = await api(adminUser, 'DELETE', `/api/admin/listings/${own.body.id}`);
  assert.equal(memberListing.status, 409);
  assert.equal(memberListing.body.code, 'MEMBER_LISTING');
});

// ---- Search suggestions (landing + Explore search bars) -----------------------------------------------
test('search suggestions: each result is one eligible, open listing (its id opens its details), grouped SplitRush / Verified Sellers', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminUser = await makeUser('admin', 'admin');
  const tag = `qz${uid()}`;                                   // unique text so other tests' data never matches
  const named = async (name, opts) => { const id = await makeService(); await db.query('UPDATE services SET name=$2 WHERE id=$1', [id, name]); return { id, plan: await makePlan(id, opts) }; };
  const both = await named(`${tag} Stream`);
  const official = async (plan) => { const r = await api(adminUser, 'POST', '/api/admin/official-listings', { planId: plan, profitPercent: 20, sharingMethod: 'invitation' }); assert.equal(r.status, 201, r.text); return r.body.id; };
  const memberListing = async (plan, sharer) => { const r = await api(sharer, 'POST', '/api/subscriptions', createBody(plan)); assert.equal(r.status, 201, r.text); await approve(r.body.id); return r.body.id; };

  // "Stream" is sold by SplitRush twice and by a verified seller: each listing is its own result.
  const officialIds = [await official(both.plan), await official(both.plan)];
  const memberId = await memberListing(both.plan, await makeSharer());
  // Unverified, suspended and full listings don't count.
  const unverified = await named(`${tag} Unverified`);
  const pending = await makeSharer();
  await memberListing(unverified.plan, pending);
  await db.query(`UPDATE owner_profiles SET verification_status='pending' WHERE user_id=$1`, [pending.id]);
  const suspended = await named(`${tag} Suspended`);
  const gone = await makeSharer();
  await memberListing(suspended.plan, gone);
  await db.query(`UPDATE users SET account_status='suspended' WHERE id=$1`, [gone.id]);
  const full = await named(`${tag} Full`, { seats: 2, originalPrice: 120000 });
  const fullId = await official(full.plan);
  await joinWithWallet(fullId, 'a@example.com'); await joinWithWallet(fullId, 'b@example.com');
  const paused = await named(`${tag} Paused`);
  await db.query(`UPDATE subscriptions SET status='paused' WHERE id=$1`, [await official(paused.plan)]);

  const res = await api(null, 'GET', `/api/services/suggestions?q=${tag.toUpperCase()}`);   // public, case-insensitive
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.official.map((s) => s.name), [`${tag} Stream`, `${tag} Stream`]);
  assert.deepEqual(res.body.official.map((s) => s.id).sort(), [...officialIds].sort(), 'the exact listing ids');
  assert.deepEqual(res.body.verified.map((s) => s.id), [memberId]);
  assert.deepEqual(Object.keys(res.body.official[0]).sort(), ['id', 'logoPath', 'name', 'period', 'plan', 'price', 'slug'], 'public listing fields only');
  assert.ok(res.body.official.every((s) => Number.isInteger(s.price) && s.price > 0), 'seat price in kobo');
  assert.ok(!res.text.includes('owner') && !res.text.includes('host'), 'no seller details');
  // Each result's id opens exactly that listing.
  assert.equal((await api(null, 'GET', `/api/subscriptions/${memberId}`)).body.id, memberId);

  // Prefix matches come first; LIKE wildcards are matched literally; empty text is refused.
  const early = await named(`Stream ${tag}`);
  await official(early.plan);
  assert.deepEqual((await api(null, 'GET', `/api/services/suggestions?q=${tag.slice(0, 4)}`)).body.official.map((s) => s.name).slice(0, 1), [`${tag} Stream`]);
  assert.deepEqual((await api(null, 'GET', '/api/services/suggestions?q=stream%20' + tag)).body.official.map((s) => s.name), [`Stream ${tag}`]);
  assert.deepEqual((await api(null, 'GET', '/api/services/suggestions?q=_')).body, { official: [], verified: [] });
  assert.equal((await api(null, 'GET', '/api/services/suggestions?q=%20%20')).status, 400);

  // The public listing list carries the service slug Explore filters on.
  const list = await api(null, 'GET', '/api/subscriptions?limit=200');
  assert.ok(list.body.some((l) => l.service_slug === res.body.official[0].slug && l.ownership_type === 'official'));
});

// ---- Home carousels: Best Selling and New Offers (GET /api/subscriptions?sort=) -------------------------
test('best selling ranks by real purchases and new offers by publish date; both drop full listings and your own', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const sharer = await makeSharer();
  const viewer = await makeUser('viewer');
  const plan3 = await makePlan(await makeService(), { seats: 3, originalPrice: 120000 });
  const plan2 = await makePlan(await makeService(), { seats: 2, originalPrice: 120000 });
  const listing = async (plan, createdAt) => {
    const r = await api(sharer, 'POST', '/api/subscriptions', createBody(plan));
    assert.equal(r.status, 201, r.text);
    await approve(r.body.id);
    await db.query('UPDATE subscriptions SET created_at=$2 WHERE id=$1', [r.body.id, createdAt]);
    return r.body.id;
  };
  const twoSold = await listing(plan3, '2026-01-01');        // 2 purchases, 1 seat free
  const oneSold = await listing(plan3, '2026-01-03');        // 1 purchase
  const refunded = await listing(plan3, '2026-01-02');       // its only purchase was refunded
  const fresh = await listing(plan3, '2026-01-05');          // newest, nothing sold
  const full = await listing(plan2, '2026-01-04');           // sold out
  await joinWithWallet(twoSold, 'a@example.com'); await joinWithWallet(twoSold, 'b@example.com');
  await joinWithWallet(oneSold, 'c@example.com');
  await joinWithWallet(refunded, 'd@example.com');
  await db.query(`UPDATE memberships SET status='refunded' WHERE subscription_id=$1`, [refunded]);
  await joinWithWallet(full, 'e@example.com'); await joinWithWallet(full, 'f@example.com');
  const mine = [twoSold, oneSold, refunded, fresh, full];
  const ours = (rows) => rows.map((r) => r.id).filter((id) => mine.includes(id));

  const best = await api(viewer, 'GET', '/api/subscriptions?sort=best_selling&limit=200');
  assert.equal(best.status, 200, best.text);
  assert.deepEqual(ours(best.body), [twoSold, oneSold], 'most purchases first; no sales, refunded-only and full listings left out');
  assert.ok(best.body.every((r) => r.available_seats > 0 && r.sold_count > 0));
  for (let i = 1; i < best.body.length; i += 1) assert.ok(best.body[i - 1].sold_count >= best.body[i].sold_count);

  const fresh1 = await api(viewer, 'GET', '/api/subscriptions?sort=newest&limit=200');
  assert.deepEqual(ours(fresh1.body), [fresh, oneSold, refunded, twoSold], 'newest first, the full listing left out');
  assert.ok(fresh1.body.every((r) => r.available_seats > 0));

  // At most `limit` cards; the seller never sees their own listings in these rows.
  assert.ok((await api(viewer, 'GET', '/api/subscriptions?sort=newest&limit=10')).body.length <= 10);
  assert.deepEqual(ours((await api(sharer, 'GET', '/api/subscriptions?sort=newest&limit=200')).body), []);
  // Without ?sort= the list is unchanged: full listings and your own still appear.
  assert.ok(ours((await api(sharer, 'GET', '/api/subscriptions?limit=200')).body).includes(full));

  // Join window data: the host and members appear only as generated avatars, never as ids or initials.
  await db.query(`UPDATE memberships SET status='active' WHERE subscription_id=$1`, [twoSold]);
  const { avatarUri } = require('../src/utils/avatar');
  const detail = await api(viewer, 'GET', `/api/subscriptions/${twoSold}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.host_avatar, avatarUri(sharer.id));
  assert.equal(detail.body.member_avatars.length, 2);
  assert.ok(detail.body.member_avatars.every((uri) => uri.startsWith('data:image/svg+xml;')));
  assert.equal(detail.body.member_ids, undefined);
  assert.equal(detail.body.member_initials, undefined);
  const { rows: memberIds } = await db.query('SELECT user_id FROM memberships WHERE subscription_id=$1', [twoSold]);
  assert.ok(memberIds.every(({ user_id: id }) => !detail.text.includes(id)), 'member ids never leave the server');
  assert.equal((await api(viewer, 'GET', '/api/subscriptions?limit=200')).body.find((r) => r.id === twoSold).member_initials, undefined);
});

test('/subscriptions/<id> has no page of its own: it opens the details window on the landing page or Explore', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const member = await makeUser('viewer');
  const id = crypto.randomUUID();
  const get = async (url, user) => {
    const cookie = user ? `token=${jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}` : '';
    const res = await fetch(`${base}${url}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    return { status: res.status, location: res.headers.get('location') };
  };
  assert.deepEqual(await get(`/subscriptions/${id}`), { status: 302, location: `/?listing=${id}` });
  assert.deepEqual(await get(`/subscriptions/${id.toUpperCase()}?join=1`), { status: 302, location: `/?listing=${id}` });
  assert.deepEqual(await get(`/subscriptions/${id}`, member), { status: 302, location: `/home/explore?listing=${id}` });
  assert.deepEqual(await get('/subscriptions/https%3A%2F%2Fevil.example'), { status: 302, location: '/' });
  assert.deepEqual(await get('/subscriptions/not-a-listing', member), { status: 302, location: '/home/explore' });
  // After sign-in a new member verifies their email and comes back to the same place.
  const unverified = await makeUser('fresh');
  await db.query('UPDATE users SET email_verified=false WHERE id=$1', [unverified.id]);
  const back = await get(`/home/explore?listing=${id}`, unverified);
  assert.equal(back.status, 302);
  assert.equal(back.location, `/home/verify-email?next=${encodeURIComponent(`/home/explore?listing=${id}`)}`);
});

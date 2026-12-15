// Admins never act on records they are a party to, and admin accounts don't sell as members.
// Runs the real Express app against a THROWAWAY PostgreSQL database built from db/schema.sql
// (dropped afterwards). Records are created through the real services. Skipped without PostgreSQL.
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
const TEST_DB = `splitrush_selfreview_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let wallet; let memberships; let disputes; let refunds;

async function api(user, method, url, body) {
  const csrf = crypto.randomBytes(24).toString('hex');
  const token = jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const response = await fetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf,
      'X-Forwarded-For': `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`,
      Cookie: `csrf_token=${csrf}; token=${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, body: json, text, location: response.headers.get('location') };
}
const uid = () => crypto.randomBytes(3).toString('hex');
async function makeUser(label, role = 'user') {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,role,email_verified) VALUES ($1,$2,$3,'Tester',$4,true) RETURNING id, token_version`,
    [`${label}-${uid()}@example.com`, `${label} Tester`, label, role]);
  await db.query('INSERT INTO wallets(user_id, available_balance) VALUES ($1, 2000000)', [u.id]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  return u;
}
async function makeListing(ownerId) {
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed) VALUES ($1,$1,'active','approved',true) RETURNING id`, [`svc-${uid()}`]);
  const { rows: [listing] } = await db.query(
    `INSERT INTO subscriptions(owner_id,service_id,title,plan_price,total_seats,status,approval_status,sharing_method)
     VALUES ($1,$2,'Test plan',300000,3,'active','approved','invitation') RETURNING id`, [ownerId, service.id]);
  return listing.id;
}
// A delivered seat: `joiner` paid `sharer`'s listing from their wallet.
async function seat(sharer, joiner) {
  const listingId = await makeListing(sharer.id);
  const paid = await wallet.payWithWallet(joiner.id, listingId, undefined, true, 'seat@example.com');
  await memberships.markInvitationSent(sharer.id, paid.membershipId);
  const m = (await db.query('SELECT * FROM memberships WHERE id=$1', [paid.membershipId])).rows[0];
  const fund = (await db.query('SELECT id FROM protected_funds WHERE membership_id=$1', [m.id])).rows[0];
  return { listingId, m, fundId: fund.id };
}
const isSelfBlock = (res) => res.status === 403 && res.body && res.body.code === 'SELF_REVIEW';

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[admin-self-review] skipped: ${error.message}`);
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
    WALLET_CHECKOUT_ENABLED: 'true', PAYOUTS_ENABLED: 'false', RUN_JOBS: 'false',
  });
  jwt = require('jsonwebtoken');
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
  memberships = require('../src/services/membershipService');
  disputes = require('../src/services/disputeService');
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

test('admin accounts cannot sell as members; the share page sends them to the Official Store', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminA = await makeUser('admin', 'admin');
  const res = await api(adminA, 'POST', '/api/subscriptions', { planId: crypto.randomUUID(), profitPercent: 20, approvalMode: 'manual', sharingMethod: 'invitation', providerAttestation: true });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'ADMIN_NOT_SHARER');
  const page = await api(adminA, 'GET', '/home/share');
  assert.equal(page.status, 302);
  assert.equal(page.location, '/admin/listings');
  const member = await makeUser('member');
  assert.equal((await api(member, 'GET', '/home/share')).status, 200, 'members still reach the share page');
});

test('an admin cannot review, edit or resume their own listing; another admin can', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminA = await makeUser('admin', 'admin');
  const adminB = await makeUser('admin', 'admin');
  // An older listing owned by an admin (made before admins were blocked from sharing).
  const listingId = await makeListing(adminA.id);
  await db.query(`UPDATE subscriptions SET status='pending_review', approval_status='pending' WHERE id=$1`, [listingId]);
  const review = await api(adminA, 'POST', `/api/admin/listings/${listingId}/review`, { decision: 'approved' });
  assert.ok(isSelfBlock(review), review.text);
  assert.match(review.body.error, /your own listing\. Another admin must do this/);
  assert.ok(isSelfBlock(await api(adminA, 'PATCH', `/api/admin/listings/${listingId}`, { status: 'active' })));
  assert.equal((await db.query('SELECT approval_status FROM subscriptions WHERE id=$1', [listingId])).rows[0].approval_status, 'pending', 'nothing changed');
  // The approvals page explains it instead of showing the review form.
  const page = await api(adminA, 'GET', '/admin/approvals');
  assert.match(page.text, /This is your own listing/);
  // Another admin reviews it normally.
  const byB = await api(adminB, 'POST', `/api/admin/listings/${listingId}/review`, { decision: 'rejected', feedback: 'Test listing' });
  assert.equal(byB.status, 200, byB.text);
  // A problem incident on the admin's listing can't be resolved (or the listing resumed) by them.
  const { rows: [incident] } = await db.query(`INSERT INTO access_incidents(subscription_id) VALUES ($1) RETURNING id`, [listingId]);
  assert.ok(isSelfBlock(await api(adminA, 'POST', `/api/admin/incidents/${incident.id}/resolve`, { resumeListing: true, note: 'All fixed now, resuming' })));
});

test('an admin cannot verify, re-tier, strike or change the status of their own account', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminA = await makeUser('admin', 'admin');
  const adminB = await makeUser('admin', 'admin');
  const attempts = [
    ['POST', `/api/admin/sharers/${adminA.id}/verify`, { status: 'verified' }],
    ['POST', `/api/admin/sharers/${adminA.id}/tier`, { tier: 'established' }],
    ['POST', `/api/admin/sharers/${adminA.id}/strike`, { reason: 'Testing a strike on myself' }],
    ['PATCH', `/api/admin/members/${adminA.id}/status`, { status: 'suspended', reason: 'Testing on my own account' }],
  ];
  for (const [method, url, body] of attempts) assert.ok(isSelfBlock(await api(adminA, method, url, body)), url);
  const byB = await api(adminB, 'POST', `/api/admin/sharers/${adminA.id}/verify`, { status: 'verified' });
  assert.ok(!isSelfBlock(byB), 'another admin is not blocked');
});

test('an admin cannot act on a case, seat, earning or refund where they are the joiner or the sharer', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminA = await makeUser('admin', 'admin');
  const adminB = await makeUser('admin', 'admin');
  const sharer = await makeUser('sharer');
  // Admin A joined (and paid for) a member's seat, then opened a case about it.
  const { m, fundId } = await seat(sharer, adminA);
  const d = await disputes.openDispute(adminA.id, { membershipId: m.id, reason: 'other_fulfilment_failure', description: 'Something is wrong with this plan today' });
  for (const [url, body] of [
    [`/api/admin/disputes/${d.id}/review`, {}],
    [`/api/admin/disputes/${d.id}/decision`, { decision: 'full_refund', reason: 'Refunding myself in full' }],
    [`/api/admin/disputes/${d.id}/request-evidence`, { message: 'Please send me evidence now' }],
    [`/api/admin/disputes/${d.id}/messages`, { message: 'Hello from SplitRush' }],
    [`/api/admin/memberships/${m.id}/cancel-undelivered`, { reason: 'Cancelling my own seat here' }],
    [`/api/admin/memberships/${m.id}/message-sharer`, { message: 'Please fix my seat' }],
    [`/api/admin/funds/${fundId}/hold`, { reason: 'Holding the sharer money for my case' }],
    [`/api/admin/funds/${fundId}/unhold`, { reason: 'Releasing the hold on this money' }],
  ]) {
    const res = await api(adminA, 'POST', url, body);
    assert.ok(isSelfBlock(res), `${url}: ${res.status} ${res.text}`);
  }
  // A refund of admin A's own payment.
  const r = await db.withTransaction((c) => refunds.createRefund(c, { paymentId: m.payment_id, membershipId: m.id, amount: 10000, reason: 'dispute_partial', status: 'pending_admin', key: `t:${uid()}` }));
  assert.ok(isSelfBlock(await api(adminA, 'POST', `/api/admin/refunds/${r.id}/approve`)));
  assert.ok(isSelfBlock(await api(adminA, 'POST', `/api/admin/refunds/${r.id}/reject`, { reason: 'Rejecting my own refund' })));
  // Another admin handles the same records normally.
  assert.ok(!isSelfBlock(await api(adminB, 'POST', `/api/admin/disputes/${d.id}/messages`, { message: 'Hello from SplitRush' })));
  // (The open case already froze this earning, so B gets the normal business answer, not SELF_REVIEW.)
  const hold = await api(adminB, 'POST', `/api/admin/funds/${fundId}/hold`, { reason: 'Holding while the case is open' });
  assert.ok(!isSelfBlock(hold), hold.text);
  assert.ok(!isSelfBlock(await api(adminB, 'POST', `/api/admin/refunds/${r.id}/reject`, { reason: 'Rejected by another admin' })));
});

test('an admin cannot review their own withdrawal', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminA = await makeUser('admin', 'admin');
  const adminB = await makeUser('admin', 'admin');
  const { rows: [account] } = await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,created_at,updated_at,
                                     account_last4,status,is_active,withdrawals_enabled_at,bank_provider)
     VALUES ($1,'Test Bank','044','0123456789','Admin Tester',true, now()-interval '100 hours', now()-interval '100 hours',
             '6789','verified',true, now()-interval '28 hours','paystack') RETURNING id`, [adminA.id]);
  // Admin accounts can't request withdrawals (owner decision H); one made before the account became an
  // admin still can't be decided by its owner (approve, reject or mark failed).
  const { rows: [{ wallet_id: walletId }] } = await db.query('SELECT id AS wallet_id FROM wallets WHERE user_id=$1', [adminA.id]);
  await db.query('UPDATE wallets SET reserved_balance = 1000000 WHERE id=$1', [walletId]);
  const { rows: [{ id }] } = await db.query(
    `INSERT INTO wallet_withdrawals(user_id,wallet_id,withdrawal_account_id,amount,fee,net_amount,status,reference,idempotency_key,source,provider,
                                    bank_name,bank_code,account_name,account_last4)
     VALUES ($1,$2,$3,1000000,0,1000000,'requested',$4,$5,'spending','manual','Test Bank','044','Admin Tester','6789') RETURNING id`,
    [adminA.id, walletId, account.id, `wd_${crypto.randomUUID()}`, crypto.randomUUID()]);
  assert.ok(isSelfBlock(await api(adminA, 'POST', `/api/admin/withdrawals/${id}/approve`, { bankReference: 'NIP-1' })));
  assert.ok(isSelfBlock(await api(adminA, 'POST', `/api/admin/withdrawals/${id}/reject`, { reason: 'Other', note: 'self' })));
  assert.ok(isSelfBlock(await api(adminA, 'POST', `/api/admin/withdrawals/${id}/fail`, { reason: 'Bank returned it', reversalReference: 'REV-1' })));
  assert.equal((await db.query('SELECT status FROM wallet_withdrawals WHERE id=$1', [id])).rows[0].status, 'requested', 'nothing changed');
  const byB = await api(adminB, 'POST', `/api/admin/withdrawals/${id}/reject`, { reason: 'Other', note: 'Rejected by another admin' });
  assert.equal(byB.status, 200, byB.text);
  assert.equal(byB.body.changed, true);
});

test('an admin cannot resolve a held transfer of their own (seat payment or wallet top-up)', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const adminA = await makeUser('admin', 'admin');
  const { rows: [w] } = await db.query('SELECT id FROM wallets WHERE user_id=$1', [adminA.id]);
  const { rows: [deposit] } = await db.query(
    `INSERT INTO wallet_funding_attempts(user_id,wallet_id,tx_ref,amount,status,expires_at)
     VALUES ($1,$2,$3,100000,'manual_review',now()) RETURNING id`, [adminA.id, w.id, `WFD-${uid()}`]);
  const res = await api(adminA, 'POST', `/api/admin/held-deposits/${deposit.id}/resolve`, { action: 'credit_wallet', note: 'Crediting my own deposit' });
  assert.ok(isSelfBlock(res), res.text);
  const listingId = await makeListing((await makeUser('sharer')).id);
  const { rows: [payment] } = await db.query(
    `INSERT INTO payments(user_id,subscription_id,purpose,flutterwave_reference,payment_method,amount,currency,platform_fee,owner_earning,status,needs_manual_review)
     VALUES ($1,$2,'new',$3,'bank_transfer',330000,'NGN',30000,300000,'flagged',true) RETURNING id`, [adminA.id, listingId, `BT-${uid()}`]);
  assert.ok(isSelfBlock(await api(adminA, 'POST', `/api/admin/held-payments/${payment.id}/resolve`, { action: 'returned_externally', note: 'Closing my own payment' })));
  assert.equal((await db.query('SELECT status FROM wallet_funding_attempts WHERE id=$1', [deposit.id])).rows[0].status, 'manual_review', 'nothing changed');
});

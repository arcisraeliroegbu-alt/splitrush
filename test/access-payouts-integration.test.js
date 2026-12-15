// End-to-end tests for access delivery, the 30-day earnings hold, refunds to the wallet, sharer
// debts and reviewed withdrawals, against a THROWAWAY PostgreSQL database built from db/schema.sql.
// Time is simulated by moving stored timestamps. Flutterwave is simulated at the fetch() level.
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
const TEST_DB = `splitrush_access_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let wallet; let withdrawals; let memberships; let payouts; let refunds; let disputes; let accessAdmin; let notifications; let payments;

// ---- Simulated Flutterwave (transfers only) -------------------------------------------------------
const flw = { counter: 0, transfers: new Map(), sent: [], failNextTransfer: null };
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
async function fakeFetch(url, options = {}) {
  const route = new URL(url).pathname.replace(/^\/v3/, '');
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : {};
  if (route === '/transfers' && method === 'POST') {
    if (flw.failNextTransfer) { const status = flw.failNextTransfer; flw.failNextTransfer = null; return json(status, { status: 'error', message: `simulated ${status}` }); }
    flw.counter += 1;
    const transfer = { id: 80000 + flw.counter, reference: body.reference, amount: body.amount, status: 'NEW' };
    flw.transfers.set(String(transfer.id), transfer);
    flw.sent.push(body);
    return json(200, { status: 'success', data: transfer });
  }
  const m = route.match(/^\/transfers\/(\d+)$/);
  if (m && method === 'GET') {
    const t = flw.transfers.get(m[1]);
    return t ? json(200, { status: 'success', data: t }) : json(404, { status: 'error' });
  }
  return json(404, { status: 'error', message: `unmocked ${method} ${route}` });
}

// ---- Fixtures ---------------------------------------------------------------------------------------
const uid = () => crypto.randomBytes(3).toString('hex');
async function makeUser(label, role = 'user') {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,role,email_verified) VALUES ($1,$2,$3,'Tester',$4,true) RETURNING id, email`,
    [`${label}-${uid()}@example.com`, `${label} Tester`, label, role]);
  await db.query('INSERT INTO wallets(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
  return u;
}
const giveBalance = (userId, kobo) => db.query('UPDATE wallets SET available_balance=available_balance+$2 WHERE user_id=$1', [userId, kobo]);
async function makeListing({ price = 500000, seats = 3, method = 'invitation', tier = 'established', credentials = true } = {}) {
  const owner = await makeUser('owner');
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,$2,'verified')`, [owner.id, tier]);
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed,credential_sharing_allowed)
     VALUES ($1,$1,'active','approved',true,true) RETURNING id`, [`svc-${uid()}`]);
  const { rows: [listing] } = await db.query(
    `INSERT INTO subscriptions(owner_id,service_id,title,plan_price,total_seats,status,approval_status,sharing_method)
     VALUES ($1,$2,'Test plan',$3,$4,'active','approved',$5) RETURNING id`, [owner.id, service.id, price, seats, method]);
  if (method === 'credentials' && credentials) {
    await db.query(`INSERT INTO subscription_credentials(subscription_id,ciphertext,nonce,auth_tag,updated_by) VALUES ($1,$2,$3,$4,$5)`,
      [listing.id, Buffer.from('x'), crypto.randomBytes(12), crypto.randomBytes(16), owner.id]);
  }
  return { id: listing.id, owner: owner.id };
}
async function join(listing, inviteEmail) {
  const joiner = await makeUser('joiner');
  await giveBalance(joiner.id, 550000);
  const result = await wallet.payWithWallet(joiner.id, listing.id, undefined, true, inviteEmail);
  const m = (await db.query('SELECT * FROM memberships WHERE id=$1', [result.membershipId])).rows[0];
  return { joiner, m, result };
}
const membership = async (id) => (await db.query('SELECT * FROM memberships WHERE id=$1', [id])).rows[0];
const fundsOf = async (membershipId) => (await db.query('SELECT * FROM protected_funds WHERE membership_id=$1 ORDER BY created_at DESC LIMIT 1', [membershipId])).rows[0];
const walletOf = async (userId) => (await db.query('SELECT * FROM wallets WHERE user_id=$1', [userId])).rows[0];
const HOUR = 3600 * 1000;
// Moves a delivered seat back in time by `hours` (its period, its earning and its release date).
async function ageSeat(membershipId, hours) {
  const i = `${hours} hours`;
  await db.query(`UPDATE memberships SET delivered_at=delivered_at-$2::interval, start_date=start_date-$2::interval, end_date=end_date-$2::interval,
                         invitation_deadline=invitation_deadline-$2::interval, created_at=created_at-$2::interval,
                         access_confirmed_at=access_confirmed_at-$2::interval WHERE id=$1`, [membershipId, i]);
  await db.query(`UPDATE protected_funds SET period_start=period_start-$2::interval, period_end=period_end-$2::interval,
                         release_eligible_at=release_eligible_at-$2::interval WHERE membership_id=$1`, [membershipId, i]);
}
async function deliver(listing, m) {
  await memberships.markInvitationSent(listing.owner, m.id);
  return membership(m.id);
}
// The user's active, verified Paystack payout account (as Settings saves it), past its hold, plus a PIN.
const PIN = '2580';
async function bankAccount(userId, { agedHours = 100 } = {}) {
  await db.query('UPDATE withdrawal_accounts SET is_active=false WHERE user_id=$1 AND is_active', [userId]);
  await db.query('INSERT INTO withdrawal_pins(user_id, pin_hash) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING',
    [userId, await require('bcryptjs').hash(PIN, 4)]);
  const { rows: [a] } = await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified,created_at,updated_at,
                                     account_last4,status,is_active,withdrawals_enabled_at,bank_provider,recipient_code)
     VALUES ($1,'Test Bank','044',$2,'Account Holder',true, now()-$3::interval, now()-$3::interval,
             right($2,4),'verified',true, now()-$3::interval + interval '48 hours','paystack','RCP_test') RETURNING id`,
    [userId, String(1000000000 + Math.floor(Math.random() * 8999999999)).slice(0, 10), `${agedHours} hours`]);
  return a.id;
}

// ---- Setup / teardown -------------------------------------------------------------------------------
test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[access-payouts-integration] skipped: ${error.message}`);
    return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await schema.end();
  process.env.FLW_SECRET_KEY = 'test-secret';
  process.env.FLW_SECRET_HASH = 'test-hash';
  process.env.WALLET_CHECKOUT_ENABLED = 'true';
  process.env.PAYOUTS_ENABLED = 'true';            // withdrawal requests open (paid by hand)
  global.fetch = fakeFetch;
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
  withdrawals = require('../src/services/withdrawalService');
  memberships = require('../src/services/membershipService');
  payouts = require('../src/services/payoutService');
  refunds = require('../src/services/refundService');
  disputes = require('../src/services/disputeService');
  accessAdmin = require('../src/services/accessAdminService');
  notifications = require('../src/services/notificationService');
  payments = require('../src/services/paymentService');
});

test.after(async () => {
  if (pool) await pool.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } catch { /* nothing to clean up */ } finally { await admin.end().catch(() => {}); }
});

// ---- Delivery and the 30-day clock --------------------------------------------------------------------
test('invite seats wait for delivery (12h deadline); the 30 days and the earning hold start at delivery', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing();
  const { joiner, m } = await join(listing, 'music.alias@example.com');
  assert.equal(m.status, 'pending_invitation');
  assert.equal(m.invite_email, 'music.alias@example.com');
  assert.equal(m.delivered_at, null);
  const deadlineHours = (new Date(m.invitation_deadline) - new Date(m.created_at)) / HOUR;
  assert.ok(Math.abs(deadlineHours - 12) < 0.01, `deadline is 12h (got ${deadlineHours})`);
  assert.equal((await walletOf(listing.owner)).pending_balance, 500000, 'sharer earning (full seat price) is on hold');

  await ageSeat(m.id, 5);                                  // the sharer delivers 5 hours after payment
  const delivered = await deliver(listing, m);
  assert.equal(delivered.status, 'active');
  assert.ok(delivered.delivered_at);
  const days = (new Date(delivered.end_date) - new Date(delivered.delivered_at)) / (24 * HOUR);
  assert.ok(Math.abs(days - 30) < 0.001, 'joiner gets a full 30 days from delivery');
  const f = await fundsOf(m.id);
  assert.equal(+new Date(f.period_end), +new Date(delivered.end_date), 'earning period follows the delivered period');
  assert.ok(Math.abs((new Date(f.release_eligible_at) - new Date(f.period_end)) / HOUR - 48) < 0.01, 'release = period end + 48h (established sharer)');
  await assert.rejects(() => memberships.markInvitationSent(listing.owner, m.id), /already delivered/);
  const n = await db.query(`SELECT 1 FROM notifications WHERE user_id=$1 AND type='invitation_sent'`, [joiner.id]);
  assert.equal(n.rowCount, 1);
});

test('every sharer waits only the 48 hours; an admin can set an extra wait for new sharers', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const { setSetting } = require('../src/config/settings');
  const admin = await makeUser('admin', 'admin');
  const waitHours = async (tier) => {
    const listing = await makeListing({ tier });
    const { m } = await join(listing);
    const d = await deliver(listing, m);
    return Math.round((new Date((await fundsOf(m.id)).release_eligible_at) - new Date(d.end_date)) / HOUR);
  };
  for (const tier of ['new', 'restricted', 'established']) assert.equal(await waitHours(tier), 48, tier);
  await setSetting('new_tier_holdback_days', 7, admin.id);
  try {
    assert.equal(await waitHours('new'), 48 + 7 * 24);
    assert.equal(await waitHours('established'), 48);
    // Migration 026 turns it off and shortens earnings still on hold, never ones already released.
    const held = await makeListing({ tier: 'new' });
    const { m } = await join(held);
    const { m: released } = await join(held);
    await db.query(`UPDATE protected_funds SET status='eligible' WHERE membership_id=$1`, [released.id]);
    await db.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '026_no_extra_sharer_wait.sql'), 'utf8'));
    const gap = async (id) => { const f = await fundsOf(id); return Math.round((new Date(f.release_eligible_at) - new Date(f.period_end)) / HOUR); };
    assert.equal(await gap(m.id), 48);
    assert.equal(await gap(released.id), 48 + 7 * 24);
  } finally { await setSetting('new_tier_holdback_days', 0, admin.id); }
  assert.equal(await waitHours('new'), 48);
});

test('shared-login listings take no joiners until login details are saved; then access is instant', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const hidden = await makeListing({ method: 'credentials', credentials: false });
  const j = await makeUser('joiner');
  await giveBalance(j.id, 550000);
  await assert.rejects(() => wallet.payWithWallet(j.id, hidden.id, undefined, true), /not ready/i);
  const ready = await makeListing({ method: 'credentials' });
  const { m } = await join(ready);
  assert.equal(m.status, 'active');
  assert.ok(m.delivered_at, 'delivered at payment');
  assert.equal(m.access_confirmed_at, null, 'access is NOT treated as confirmed just because the seat was paid');
});

test('a silent joiner is treated as having working access after 72h (and can still report later)', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing();
  const { m } = await join(listing);
  await deliver(listing, m);
  await ageSeat(m.id, 73);
  await memberships.sendAccessPulses();
  const after = await membership(m.id);
  assert.equal(after.confirmed_by, 'timeout');
  assert.ok(after.access_confirmed_at);
  // "Never received" is still accepted after an automatic confirmation.
  const r = await memberships.reportAccess(after.user_id, m.id, { reason: 'invite_missing', description: 'The invite never arrived' });
  assert.equal(r.fulfilment_status, 'interrupted');
});

// ---- Problems, the 24h fix window and leaving ---------------------------------------------------------
test('after an unfixed problem the joiner can leave: unused time refunded to the wallet, seat freed, sharer strike', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing();
  const { joiner, m } = await join(listing);
  await deliver(listing, m);
  await memberships.confirmAccess(joiner.id, m.id);
  await ageSeat(m.id, 240);                                   // 10 days into the month
  await memberships.reportAccess(joiner.id, m.id, { reason: 'lost_access', description: 'Signed out, password changed' });
  await assert.rejects(() => memberships.leaveSeat(joiner.id, m.id), /still has time/);
  await db.query(`UPDATE access_interruptions SET fix_deadline=now()-interval '1 minute' WHERE membership_id=$1`, [m.id]);
  const before = await walletOf(joiner.id);
  const [a, b] = await Promise.allSettled([memberships.leaveSeat(joiner.id, m.id), memberships.leaveSeat(joiner.id, m.id)]);
  assert.equal([a, b].filter((x) => x.status === 'fulfilled').length, 1, 'leaving twice at once refunds once');
  const after = await walletOf(joiner.id);
  const refund = (await db.query(`SELECT * FROM refunds WHERE membership_id=$1`, [m.id])).rows;
  assert.equal(refund.length, 1);
  assert.equal(refund[0].status, 'completed');
  assert.equal(refund[0].destination, 'wallet');
  const credited = after.available_balance - before.available_balance;
  assert.equal(credited, refund[0].amount);
  assert.ok(credited > 0 && credited < 550000, 'partial: only the unused part (about 20 of 30 days)');
  assert.ok(Math.abs(credited - Math.round(550000 * 480 / 720)) <= 2000, `≈ two thirds refunded (got ${credited})`);
  assert.equal((await membership(m.id)).status, 'left');
  const strikes = await db.query('SELECT 1 FROM sharer_strikes WHERE owner_id=$1', [listing.owner]);
  assert.equal(strikes.rowCount, 1, 'agreed: one strike');
  const owner = await walletOf(listing.owner);
  const f = await fundsOf(m.id);
  assert.equal(owner.pending_balance, f.owner_amount, 'the sharer\'s held balance shrank with the refund');
  await refunds.processRefund(refund[0].id);                  // re-running never credits twice
  assert.equal((await walletOf(joiner.id)).available_balance, after.available_balance);
});

test('host says fixed but it still fails: the same report reopens so the time keeps counting', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing();
  const { joiner, m } = await join(listing);
  await deliver(listing, m);
  await memberships.reportAccess(joiner.id, m.id, { reason: 'login_wrong', description: 'Wrong password' });
  await memberships.markAccessRestored(listing.owner, m.id);
  const r = await memberships.reportAccess(joiner.id, m.id, { reason: 'login_wrong', description: 'Still wrong' });
  assert.equal(r.reopened, true);
  const rows = (await db.query('SELECT * FROM access_interruptions WHERE membership_id=$1', [m.id])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].restored_at, null);
});

test('two members reporting within 24h pause the listing; only an admin resumes it', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing({ seats: 3 });
  const a = await join(listing);
  const b = await join(listing);
  await deliver(listing, a.m);
  await deliver(listing, b.m);
  await memberships.reportAccess(a.joiner.id, a.m.id, { reason: 'lost_access', description: 'Account gone' });
  let s = (await db.query('SELECT status, paused_reason FROM subscriptions WHERE id=$1', [listing.id])).rows[0];
  assert.equal(s.status, 'active', 'one report alone does not pause');
  await memberships.reportAccess(b.joiner.id, b.m.id, { reason: 'lost_access', description: 'Account gone too' });
  s = (await db.query('SELECT status, paused_reason FROM subscriptions WHERE id=$1', [listing.id])).rows[0];
  assert.deepEqual(s, { status: 'paused', paused_reason: 'group_report' });
  const { rows: [incident] } = await db.query(`SELECT * FROM access_incidents WHERE subscription_id=$1 AND status='open'`, [listing.id]);
  assert.ok(incident);
  const newcomer = await makeUser('late');
  await giveBalance(newcomer.id, 550000);
  await assert.rejects(() => wallet.payWithWallet(newcomer.id, listing.id, undefined, true), /not available/i);
  const adminUser = await makeUser('admin', 'admin');
  await accessAdmin.resolveIncident(adminUser.id, incident.id, { resumeListing: true, note: 'Checked: access restored for all' });
  s = (await db.query('SELECT status, paused_reason FROM subscriptions WHERE id=$1', [listing.id])).rows[0];
  assert.deepEqual(s, { status: 'active', paused_reason: null });
});

test('access not delivered in 12h: the joiner cancels for a full refund to the wallet and the sharer gets a strike', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing();
  const { joiner, m } = await join(listing);
  await assert.rejects(() => memberships.cancelNoDelivery(joiner.id, m.id), /12-hour/);
  await db.query(`UPDATE memberships SET invitation_deadline=now()-interval '1 minute' WHERE id=$1`, [m.id]);
  const before = (await walletOf(joiner.id)).available_balance;
  await memberships.cancelNoDelivery(joiner.id, m.id);
  assert.equal((await walletOf(joiner.id)).available_balance - before, 550000, 'full amount back in the wallet');
  assert.equal((await membership(m.id)).status, 'cancelled_no_delivery');
  assert.equal((await walletOf(listing.owner)).pending_balance, 0, 'sharer\'s held earning removed');
  assert.equal((await db.query('SELECT 1 FROM sharer_strikes WHERE owner_id=$1', [listing.owner])).rowCount, 1);
});

test('unresolved problems and undelivered seats become SplitRush cases when the period + 48h ends', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing({ seats: 3 });
  const a = await join(listing);
  await deliver(listing, a.m);
  await memberships.reportAccess(a.joiner.id, a.m.id, { reason: 'lost_access', description: 'Stopped working' });
  const b = await join(listing);                                // never delivered
  for (const id of [a.m.id, b.m.id]) {
    await db.query(`UPDATE protected_funds SET period_end=now()-interval '49 hours' WHERE membership_id=$1`, [id]);
  }
  await memberships.escalateUnresolved();
  const da = (await db.query('SELECT * FROM disputes WHERE membership_id=$1', [a.m.id])).rows;
  const dbb = (await db.query('SELECT * FROM disputes WHERE membership_id=$1', [b.m.id])).rows;
  assert.equal(da.length, 1);
  assert.equal(da[0].status, 'awaiting_sharer');
  assert.equal(dbb.length, 1);
  assert.equal(dbb[0].reason, 'no_access');
  const i = (await db.query('SELECT escalated_dispute_id FROM access_interruptions WHERE membership_id=$1', [a.m.id])).rows[0];
  assert.equal(i.escalated_dispute_id, da[0].id);
  await memberships.escalateUnresolved();                       // idempotent
  assert.equal((await db.query('SELECT 1 FROM disputes WHERE membership_id=ANY($1)', [[a.m.id, b.m.id]])).rowCount, 2);
});

// ---- Release, holds, debts ------------------------------------------------------------------------------
test('earnings release to the sharer wallet once, only when every rule holds; admin holds block release', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing({ seats: 3 });
  const clean = await join(listing);
  const problem = await join(listing);
  const held = await join(listing);
  for (const s of [clean, problem, held]) await deliver(listing, s.m);
  await memberships.reportAccess(problem.joiner.id, problem.m.id, { reason: 'lost_access', description: 'Down' });
  const adminUser = await makeUser('admin', 'admin');
  await payouts.holdFund(adminUser.id, (await fundsOf(held.m.id)).id, 'Checking an unusual pattern');
  for (const s of [clean, problem, held]) await ageSeat(s.m.id, 30 * 24 + 49);
  await Promise.all([payouts.evaluateFundsRelease(), payouts.evaluateFundsRelease()]);   // concurrent runs
  await payouts.evaluateFundsRelease();
  const w = await walletOf(listing.owner);
  assert.equal(w.earnings_balance, 500000, 'only the clean seat was released (to the Earnings balance), exactly once');
  assert.equal(w.available_balance, 0, 'earnings never land in the Spending balance');
  assert.equal(w.pending_balance, 1000000);
  assert.equal((await fundsOf(problem.m.id)).status, 'protected', 'open problem blocks release');
  assert.equal((await fundsOf(held.m.id)).status, 'on_hold');
  await payouts.unholdFund(adminUser.id, (await fundsOf(held.m.id)).id, 'Checked, all fine');
  await payouts.evaluateFundsRelease();
  assert.equal((await walletOf(listing.owner)).earnings_balance, 1000000);
  const ledger = await db.query(`SELECT count(*)::int n FROM financial_ledger WHERE transaction_type='earning_released'`);
  assert.ok(ledger.rows[0].n >= 2);
});

test('a release run that fails half-way changes nothing; the next run releases exactly once (monitored job)', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const ledger = require('../src/services/ledgerService');
  const monitoring = require('../src/monitoring');
  const { runExclusive } = require('../src/jobs');
  const listing = await makeListing({ seats: 3 });
  const a = await join(listing);
  const b = await join(listing);
  for (const s of [a, b]) { await deliver(listing, s.m); await ageSeat(s.m.id, 30 * 24 + 49); }
  const before = await walletOf(listing.owner);
  const reports = [];
  const oldSink = monitoring.setSink((kind, error, context) => reports.push({ kind, error, context }));
  monitoring.resetThrottle();
  const record = ledger.record;
  let calls = 0;
  ledger.record = async (...args) => { calls += 1; if (calls === 2) throw new Error('simulated crash after the first earning'); return record(...args); };
  const quiet = { log() {}, error() {} };
  try {
    assert.equal(await runExclusive('evaluateFundsRelease', () => payouts.evaluateFundsRelease(), { log: quiet }), 'failed');
  } finally { ledger.record = record; }
  try {
    const mid = await walletOf(listing.owner);
    assert.equal(mid.earnings_balance, before.earnings_balance, 'the failed run rolled back completely: nothing half-released');
    assert.equal(mid.pending_balance, before.pending_balance);
    assert.equal((await fundsOf(a.m.id)).status, 'protected');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].context.job, 'evaluateFundsRelease');
    assert.equal(reports[0].context.area, 'job');
    assert.equal(await runExclusive('evaluateFundsRelease', () => payouts.evaluateFundsRelease(), { log: quiet }), 'ok');
    assert.equal(await runExclusive('evaluateFundsRelease', () => payouts.evaluateFundsRelease(), { log: quiet }), 'ok');
    const after = await walletOf(listing.owner);
    assert.equal(after.earnings_balance - before.earnings_balance, 1000000, 'both seats released once, never twice');
    const rows = await db.query(`SELECT count(*)::int n FROM wallet_transactions WHERE reference = ANY($1)`,
      [[`EARN-AVAILABLE-${(await fundsOf(a.m.id)).id}`, `EARN-AVAILABLE-${(await fundsOf(b.m.id)).id}`]]);
    assert.equal(rows.rows[0].n, 2);
  } finally { monitoring.setSink(oldSink); }
});

test('a refund after release becomes a sharer debt: recovered from the next earning, withdrawals paused meanwhile', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing({ seats: 3 });
  const first = await join(listing);
  await deliver(listing, first.m);
  await ageSeat(first.m.id, 30 * 24 + 49);
  await payouts.evaluateFundsRelease();
  assert.equal((await walletOf(listing.owner)).earnings_balance, 500000);
  // Exceptional late refund (e.g. a case reopened by an admin) after the earning was released.
  const r = await db.withTransaction((c) => refunds.createRefund(c, { paymentId: first.m.payment_id, membershipId: first.m.id, amount: 550000, reason: 'dispute_full', status: 'approved', key: `test:${first.m.id}` }));
  const joinerBefore = (await walletOf(first.joiner.id)).available_balance;
  await refunds.processRefund(r.id);
  assert.equal((await walletOf(first.joiner.id)).available_balance - joinerBefore, 550000, 'joiner refunded at once');
  const debt = (await db.query('SELECT * FROM sharer_debts WHERE refund_id=$1', [r.id])).rows[0];
  assert.equal(debt.status, 'open');
  assert.equal(debt.amount, 500000);
  const account = await bankAccount(listing.owner);
  assert.ok(account);
  await assert.rejects(() => withdrawals.request({ id: listing.owner, role: 'user' }, { amount: 5000, source: 'earnings', pin: PIN }, crypto.randomUUID()), /owe/);
  const second = await join(listing);
  await deliver(listing, second.m);
  await ageSeat(second.m.id, 30 * 24 + 49);
  await payouts.evaluateFundsRelease();
  const settled = (await db.query('SELECT * FROM sharer_debts WHERE id=$1', [debt.id])).rows[0];
  assert.equal(settled.status, 'settled');
  assert.equal(settled.recovered_amount, 500000);
  assert.equal((await walletOf(listing.owner)).earnings_balance, 500000, '500k + 500k released - 500k recovered');
});

test('a sharer can choose to clear a debt from their balance', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing();
  const s = await join(listing);
  await deliver(listing, s.m);
  await ageSeat(s.m.id, 30 * 24 + 49);
  await payouts.evaluateFundsRelease();
  await db.query('UPDATE wallets SET earnings_balance=earnings_balance+100000 WHERE user_id=$1', [listing.owner]);
  const r = await db.withTransaction((c) => refunds.createRefund(c, { paymentId: s.m.payment_id, membershipId: s.m.id, amount: 550000, reason: 'dispute_full', status: 'approved', key: `test2:${s.m.id}` }));
  await refunds.processRefund(r.id);
  const paid = await payouts.payDebtsFromBalance(listing.owner);
  assert.equal(paid.paid, 500000);
  assert.equal(paid.remaining, 0);
  assert.equal((await walletOf(listing.owner)).earnings_balance, 100000);
  await assert.rejects(() => payouts.payDebtsFromBalance(listing.owner), /do not owe/);
});

// Withdrawals themselves (Paystack transfers, PIN, limits, review, webhooks) are tested in
// test/withdrawals.test.js; the old Flutterwave payout path was retired (design/WITHDRAWALS.md).

// ---- Renewal, disputes, notifications ----------------------------------------------------------------------
test('renewal costs the same as joining and starts right after the current month', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing();
  const { joiner, m } = await join(listing);
  const delivered = await deliver(listing, m);
  const quote = await wallet.renewalQuote(joiner.id, m.id);
  assert.deepEqual(quote, { membershipId: m.id, seatPrice: 500000, platformFee: 50000, total: 550000 });
  await giveBalance(joiner.id, 550000);
  await wallet.renewWithWallet(joiner.id, m.id);
  const after = await membership(m.id);
  assert.equal(+new Date(after.end_date) - +new Date(delivered.end_date), 30 * 24 * HOUR);
  const p = (await db.query(`SELECT * FROM payments WHERE membership_id=$1 AND purpose='renewal'`, [m.id])).rows[0];
  assert.equal(p.amount, 550000);
  assert.equal(p.owner_earning, 500000, 'sharer keeps the full seat price');
  await memberships.reportAccess(joiner.id, m.id, { reason: 'lost_access', description: 'Down again' });
  await assert.rejects(() => wallet.renewWithWallet(joiner.id, m.id), /open access problem/);
});

test('a joiner who personally confirmed access cannot claim it never worked; an auto-confirmed one can', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing({ seats: 3 });
  const a = await join(listing);
  await deliver(listing, a.m);
  await memberships.confirmAccess(a.joiner.id, a.m.id);
  await assert.rejects(() => disputes.openDispute(a.joiner.id, { membershipId: a.m.id, reason: 'no_access', description: 'It never worked for me at all' }), /confirmed access/);
  const b = await join(listing);
  await deliver(listing, b.m);
  await ageSeat(b.m.id, 73);
  await memberships.sendAccessPulses();
  const d = await disputes.openDispute(b.joiner.id, { membershipId: b.m.id, reason: 'no_access', description: 'It never worked for me at all' });
  assert.equal(d.status, 'awaiting_sharer');
  assert.equal((await fundsOf(b.m.id)).status, 'disputed', 'earning frozen while the case is open');
});

test('notification emails are sent once each and never contain login details', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing({ method: 'credentials' });
  await join(listing);
  const sent = [];
  const fakeEmail = { isConfigured: () => true, sendNotification: async (to, name, message, url) => { sent.push({ to, message, url }); } };
  await Promise.all([notifications.sendPendingEmails(db, fakeEmail), notifications.sendPendingEmails(db, fakeEmail)]);
  const { rows: [counts] } = await db.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE emailed_at IS NOT NULL)::int AS emailed,
            count(*) FILTER (WHERE email_attempts > 1)::int AS retried FROM notifications`);
  assert.equal(counts.emailed, counts.total, 'every notification emailed');
  assert.equal(sent.length, counts.total, 'each notification emailed exactly once, even with two workers');
  assert.equal(counts.retried, 0);
  assert.ok(sent.length >= 2);
  assert.ok(sent.every((s) => !/password/i.test(s.message)));
  assert.ok(sent.some((s) => /\/home\/subs\//.test(s.url)), 'joiner link opens their subscription page');
  assert.ok(sent.some((s) => /\/home\/listings$/.test(s.url)), 'sharer link opens My shared plans');
});

test('permissions: people only reach their own seats, cases, earnings and withdrawals', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  const listing = await makeListing({ seats: 3 });
  const { joiner, m } = await join(listing);
  const stranger = await makeUser('stranger');
  const otherSharer = await makeListing();
  await assert.rejects(() => memberships.getJoinerDetail(stranger.id, m.id), /not found/i);
  await assert.rejects(() => memberships.getJoinerDetail(listing.owner, m.id), /not found/i, 'the sharer does not see the joiner page');
  await assert.rejects(() => memberships.markInvitationSent(otherSharer.owner, m.id), /not found/i);
  await assert.rejects(() => memberships.markInvitationSent(joiner.id, m.id), /not found/i);
  await assert.rejects(() => memberships.updateInviteEmail(stranger.id, m.id, 'x@example.com'), /not found/i);
  await deliver(listing, m);
  await assert.rejects(() => memberships.reportAccess(stranger.id, m.id, { reason: 'other', description: 'Not my seat at all' }), /not found/i);
  await assert.rejects(() => memberships.markAccessRestored(stranger.id, m.id), /not found/i);
  await assert.rejects(() => memberships.leaveSeat(stranger.id, m.id), /not found/i);
  await assert.rejects(() => disputes.openDispute(stranger.id, { membershipId: m.id, reason: 'other_fulfilment_failure', description: 'Trying to open a case on a stranger seat' }), /not found/i);
  const d = await disputes.openDispute(joiner.id, { membershipId: m.id, reason: 'other_fulfilment_failure', description: 'Something is wrong with this plan today' });
  await assert.rejects(() => disputes.getDetail({ id: stranger.id, role: 'user' }, d.id), /not found/i);
  const asSharer = await disputes.getDetail({ id: listing.owner, role: 'user' }, d.id);
  assert.equal(asSharer.suggestedRefund, undefined, 'admin-only money details are hidden from participants');
  const strangerAccount = await bankAccount(stranger.id);
  await giveBalance(stranger.id, 1000000);
  assert.ok(strangerAccount);
  await db.query('INSERT INTO withdrawal_pins(user_id, pin_hash) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING', [joiner.id, await require('bcryptjs').hash(PIN, 4)]);
  await giveBalance(joiner.id, 1000000);
  await assert.rejects(() => withdrawals.request({ id: joiner.id, role: 'user' }, { amount: 5000, source: 'spending', pin: PIN }, crypto.randomUUID()),
    (e) => e.code === 'NO_PAYOUT_ACCOUNT', "withdrawals only go to your own account; another member's is never used");
  const earnings = await payouts.getEarnings(stranger.id);
  assert.equal(earnings.items.length, 0);
  const list = await memberships.listForUser(listing.owner);
  assert.ok(list.every((row) => row.invite_email === undefined), 'invite emails are not exposed through the memberships API to sharers');
});

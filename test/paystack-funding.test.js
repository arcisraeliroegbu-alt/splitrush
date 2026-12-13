// Paystack wallet top-ups (dedicated accounts) against a THROWAWAY PostgreSQL database built from
// db/schema.sql. Paystack is simulated at the fetch() level, so the real services, SQL, locks and the
// signed webhook endpoint are exercised. Skipped automatically when no PostgreSQL server is reachable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_test_${crypto.randomBytes(4).toString('hex')}`;
const SECRET = 'sk_test_fake_paystack_key';
let available = Boolean(ADMIN_URL);
let db; let pool; let funding; let held; let wallets; let server; let baseUrl;
const realFetch = global.fetch;

// ---- Simulated Paystack ---------------------------------------------------------------------------
const ps = { assigns: [], customers: new Map(), transactions: new Map(), requeries: [], verifyDown: false };
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
async function fakeFetch(url, options = {}) {
  const u = new URL(url);
  if (u.hostname !== 'api.paystack.co') return realFetch(url, options);     // our own app (webhook tests)
  assert.equal(options.headers.Authorization, `Bearer ${SECRET}`);
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : {};
  if (method === 'POST' && u.pathname === '/dedicated_account/assign') {
    ps.assigns.push(body);
    return json(200, { status: true, message: 'Assign dedicated account in progress' });
  }
  let m = u.pathname.match(/^\/customer\/(.+)$/);
  if (m) {
    const customer = ps.customers.get(decodeURIComponent(m[1]).toLowerCase());
    return customer ? json(200, { status: true, data: customer }) : json(404, { status: false, message: 'Customer not found' });
  }
  m = u.pathname.match(/^\/transaction\/verify\/(.+)$/);
  if (m) {
    if (ps.verifyDown) return json(503, { status: false, message: 'Service unavailable' });
    const tx = ps.transactions.get(decodeURIComponent(m[1]));
    return tx ? json(200, { status: true, data: tx }) : json(404, { status: false, message: 'Transaction reference not found' });
  }
  if (u.pathname === '/transaction' && method === 'GET') {
    const customer = [...ps.customers.values()].find((c) => String(c.id) === u.searchParams.get('customer'));
    const from = new Date(u.searchParams.get('from') || 0);
    const list = customer ? [...ps.transactions.values()].filter((t) => t.customer && t.customer.customer_code === customer.customer_code
      && t.status === u.searchParams.get('status') && new Date(t.paid_at) >= from) : [];
    return json(200, { status: true, data: list, meta: { total: list.length } });
  }
  if (u.pathname === '/dedicated_account/requery') {
    ps.requeries.push(Object.fromEntries(u.searchParams));
    return json(200, { status: true, message: 'We are checking the status of your transfer' });
  }
  return json(404, { status: false, message: `unmocked ${method} ${u.pathname}` });
}

let accountCounter = 0;
let txCounter = 5000;
// Paystack finishes creating the account: the customer record now carries it; returns the webhook data.
function paystackCreatesAccount(email) {
  accountCounter += 1;
  const customer = { id: 422000000 + accountCounter, email, customer_code: `CUS_${accountCounter}` };
  const dedicated = {
    account_number: String(9930000000 + accountCounter), account_name: 'SPLITRUSH/TESTER', active: true,
    bank: { name: 'Test Bank', slug: 'test-bank' },
  };
  ps.customers.set(email, { ...customer, dedicated_account: dedicated });
  ps.customers.set(customer.customer_code.toLowerCase(), { ...customer, dedicated_account: dedicated });
  return { customer, dedicated_account: dedicated };
}
// A transfer lands in a dedicated account; returns the charge.success webhook event.
function transferArrives({ to, amount, customer, channel = 'dedicated_nuban', status = 'success' }) {
  txCounter += 1;
  const reference = `ref_${txCounter}_${crypto.randomBytes(3).toString('hex')}`;
  ps.transactions.set(reference, {
    id: txCounter, reference, status, amount, currency: 'NGN', channel, fees: Math.min(30000, Math.round(amount / 100)),
    paid_at: new Date().toISOString(), customer: customer || {},
    authorization: { channel, receiver_bank_account_number: to, sender_name: 'Ada Sender', sender_bank: 'Other Bank' },
  });
  return { event: 'charge.success', data: { id: txCounter, reference, status, channel, authorization: { channel } } };
}
const waitFor = async (check, ms = 2000) => {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

// ---- Fixtures -------------------------------------------------------------------------------------
let phoneCounter = 100000000;
async function makeUser(label, { phone = true, terms = true, role = 'user' } = {}) {
  phoneCounter += 1;
  const email = `${label}-${crypto.randomBytes(3).toString('hex')}@example.com`;
  const { rows: [user] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,role,email_verified,phone,terms_version,terms_accepted_at)
     VALUES ($1,$2,$3,'Tester',$4,true,$5,$6,CASE WHEN $6::text IS NULL THEN NULL ELSE now() END) RETURNING id, email`,
    [email, `${label} Tester`, label, role, phone ? `+2348${phoneCounter}` : null, terms ? require('../src/config/constants').TERMS_VERSION : null]);
  await db.query('INSERT INTO wallets(user_id) VALUES ($1)', [user.id]);
  return user;
}
// A user whose Paystack account is active (requested, then the success webhook arrived).
async function userWithAccount(label) {
  const user = await makeUser(label);
  await funding.setupAccount(user.id, {});
  await waitFor(async () => (await accountRow(user.id)).status === 'requested');
  await funding.processWebhookEvent({ event: 'dedicatedaccount.assign.success', data: paystackCreatesAccount(user.email) });
  const row = await accountRow(user.id);
  assert.equal(row.status, 'active');
  return { ...user, account: row };
}
const accountRow = async (userId) => (await db.query('SELECT * FROM paystack_accounts WHERE user_id=$1', [userId])).rows[0];
const walletOf = async (userId) => (await db.query('SELECT * FROM wallets WHERE user_id=$1', [userId])).rows[0];
const depositsOf = async (userId) => (await db.query('SELECT * FROM paystack_deposits WHERE user_id=$1 ORDER BY created_at', [userId])).rows;

// ---- Setup / teardown ----------------------------------------------------------------------------
test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[paystack-funding] skipped: ${error.message}`);
    return;
  } finally {
    await admin.end().catch(() => {});
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await schema.end();

  process.env.PAYMENT_PROVIDER = 'paystack';
  process.env.PAYSTACK_SECRET_KEY = SECRET;
  process.env.PAYSTACK_DVA_PREFERRED_BANK = 'test-bank';
  process.env.FLW_SECRET_KEY = 'test-secret';
  process.env.FLW_SECRET_HASH = 'test-hash';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-paystack-funding-tests';
  global.fetch = fakeFetch;
  db = require('../src/config/database');
  pool = db.pool;
  funding = require('../src/services/paystackFundingService');
  held = require('../src/services/heldTransferService');
  wallets = require('../src/services/walletService');
  const app = require('../src/app');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await new Promise((r) => setTimeout(r, 100));        // let background account requests finish
  if (pool) await pool.end();
  global.fetch = realFetch;
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } catch { /* nothing to clean up */ } finally {
    await admin.end().catch(() => {});
  }
});

const it = (name, fn) => test(name, async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  await fn();
});

// ---- Webhook signature (no database needed) ---------------------------------------------------------
test('webhook signature: HMAC-SHA512 of the raw body with the secret key, compared in constant time', () => {
  const paystack = require('../src/config/paystack');
  const previous = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_signature';
  try {
    const raw = Buffer.from('{"event":"charge.success","data":{"id":1}}');
    const good = crypto.createHmac('sha512', 'sk_test_signature').update(raw).digest('hex');
    assert.equal(paystack.verifySignature(raw, good), true);
    assert.equal(paystack.verifySignature(raw, good.toUpperCase()), true);
    assert.equal(paystack.verifySignature(Buffer.from(`${raw} `), good), false);         // body changed
    assert.equal(paystack.verifySignature(raw, `${good.slice(0, -1)}0`), false);
    assert.equal(paystack.verifySignature(raw, ''), false);
    assert.equal(paystack.verifySignature(undefined, good), false);
    process.env.PAYSTACK_SECRET_KEY = '';
    assert.equal(paystack.verifySignature(raw, good), false);                              // no key: nothing passes
  } finally {
    process.env.PAYSTACK_SECRET_KEY = previous;
  }
});

// ---- Accounts -------------------------------------------------------------------------------------
it('a ready user gets exactly one account request, with name, email, phone and the configured bank', async () => {
  const user = await makeUser('ready');
  const state = await funding.setupAccount(user.id, {});
  assert.equal(state.status, 'pending');
  await waitFor(async () => (await accountRow(user.id)).status === 'requested');
  const sent = ps.assigns.filter((a) => a.email === user.email);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    email: user.email, first_name: 'ready', last_name: 'Tester', phone: sent[0].phone, preferred_bank: 'test-bank', country: 'NG',
  });
  assert.match(sent[0].phone, /^\+2348\d{9}$/);
  // Asking again (another click, the job) never sends a second request.
  await funding.setupAccount(user.id, {});
  await funding.processAccount((await accountRow(user.id)).id);
  await funding.reconcile();
  assert.equal(ps.assigns.filter((a) => a.email === user.email).length, 1);
});

it('the account becomes active from either documented success event name, and the user is told', async () => {
  for (const eventName of ['dedicatedaccount.assign.success', 'assigndedicatedaccount.success']) {
    const user = await makeUser('activate');
    await funding.setupAccount(user.id, {});
    await waitFor(async () => (await accountRow(user.id)).status === 'requested');
    const data = paystackCreatesAccount(user.email);
    await funding.processWebhookEvent({ event: eventName, data });
    const state = await funding.accountStatus(user.id);
    assert.equal(state.status, 'active');
    assert.deepEqual(state.account, { accountNumber: data.dedicated_account.account_number, accountName: 'SPLITRUSH/TESTER', bankName: 'Test Bank' });
    const { rows: notes } = await db.query(`SELECT 1 FROM notifications WHERE user_id=$1 AND type='wallet_account_ready'`, [user.id]);
    assert.equal(notes.length, 1);
  }
});

it('a missed success webhook is caught by the job reading the customer record', async () => {
  const user = await makeUser('missed');
  await funding.setupAccount(user.id, {});
  await waitFor(async () => (await accountRow(user.id)).status === 'requested');
  paystackCreatesAccount(user.email);
  await db.query(`UPDATE paystack_accounts SET requested_at=now()-interval '5 minutes' WHERE user_id=$1`, [user.id]);
  await funding.reconcile();
  assert.equal((await accountRow(user.id)).status, 'active');
});

it('while the modal waits, a status check asks Paystack directly (rate-limited per account)', async () => {
  const user = await makeUser('waiting');
  await funding.setupAccount(user.id, {});
  await waitFor(async () => (await accountRow(user.id)).status === 'requested');
  assert.equal((await funding.accountStatus(user.id)).status, 'pending');        // too soon to ask: no lookup yet
  paystackCreatesAccount(user.email);
  await db.query(`UPDATE paystack_accounts SET requested_at=now()-interval '20 seconds' WHERE user_id=$1`, [user.id]);
  const state = await funding.accountStatus(user.id);
  assert.equal(state.status, 'active');
  assert.ok(state.account.accountNumber);
});

it('setup asks for what is missing: the updated Terms and a unique phone number', async () => {
  const noTerms = await makeUser('noterms', { terms: false });
  await assert.rejects(funding.setupAccount(noTerms.id, {}), { code: 'TERMS_REQUIRED' });
  assert.equal(await accountRow(noTerms.id), undefined);
  assert.equal((await funding.setupAccount(noTerms.id, { termsAccepted: true })).status, 'pending');
  const { rows: [u] } = await db.query('SELECT terms_version, terms_accepted_at FROM users WHERE id=$1', [noTerms.id]);
  assert.equal(u.terms_version, require('../src/config/constants').TERMS_VERSION);
  assert.ok(u.terms_accepted_at);

  const google = await makeUser('google', { phone: false, terms: false });
  assert.equal((await funding.accountStatus(google.id)).status, 'needs_setup');
  await assert.rejects(funding.setupAccount(google.id, { termsAccepted: true }), { code: 'PHONE_REQUIRED' });
  const taken = (await db.query('SELECT phone FROM users WHERE id=$1', [noTerms.id])).rows[0].phone;
  await assert.rejects(funding.setupAccount(google.id, { phone: taken, termsAccepted: true }), { code: 'PHONE_IN_USE' });
  assert.equal((await funding.setupAccount(google.id, { phone: '+2348099999999', termsAccepted: true })).status, 'pending');
});

it('a refused request is retried with back-off, and a failed account can be set up again', async () => {
  const user = await makeUser('refused');
  await funding.setupAccount(user.id, {});
  await waitFor(async () => (await accountRow(user.id)).status === 'requested');
  await funding.processWebhookEvent({ event: 'dedicatedaccount.assign.failed', data: { customer: { email: user.email } } });
  const failed = await accountRow(user.id);
  assert.equal(failed.status, 'failed');
  assert.ok(new Date(failed.next_attempt_at) > new Date());
  assert.equal((await funding.accountStatus(user.id)).status, 'failed');
  assert.equal((await funding.setupAccount(user.id, {})).status, 'pending');      // fresh attempt
  await waitFor(async () => (await accountRow(user.id)).status === 'requested');
});

// ---- Deposits -------------------------------------------------------------------------------------
it('a verified transfer is credited once, whatever arrives, even with duplicate webhooks', async () => {
  const user = await userWithAccount('dep');
  const event = transferArrives({ to: user.account.account_number, amount: 730000, customer: { customer_code: user.account.customer_code, email: user.email } });
  await funding.processWebhookEvent(event);
  await funding.processWebhookEvent(event);                       // same event again
  await funding.processDeposit(event.data.reference);             // and a direct re-check
  assert.equal(Number((await walletOf(user.id)).available_balance), 730000);
  const [deposit] = await depositsOf(user.id);
  assert.equal(deposit.status, 'credited');
  assert.equal(Number(deposit.amount), 730000);
  const { rows: tx } = await db.query(`SELECT * FROM wallet_transactions WHERE user_id=$1 AND type='funding'`, [user.id]);
  assert.equal(tx.length, 1);
  assert.equal(tx[0].provider_reference, event.data.reference);
  assert.equal(tx[0].status, 'successful');

  // Below the ₦1,000 on the amount screen: still the customer's money, so still credited.
  await funding.processWebhookEvent(transferArrives({ to: user.account.account_number, amount: 50000, customer: { customer_code: user.account.customer_code } }));
  assert.equal(Number((await walletOf(user.id)).available_balance), 780000);
});

it('a transfer that would take the wallet over ₦50,000 is held in full for an admin', async () => {
  const user = await userWithAccount('cap');
  const admin = await makeUser('admin', { role: 'admin' });
  await db.query('UPDATE wallets SET available_balance=4500000 WHERE user_id=$1', [user.id]);
  await funding.processWebhookEvent(transferArrives({ to: user.account.account_number, amount: 600000, customer: { customer_code: user.account.customer_code } }));
  let w = await walletOf(user.id);
  assert.equal(Number(w.available_balance), 4500000);
  assert.equal(Number(w.funding_hold_balance), 600000);
  const [deposit] = await depositsOf(user.id);
  assert.equal(deposit.status, 'manual_review');
  assert.equal(deposit.failure_reason, 'wallet_limit_exceeded');
  const list = await held.listHeld();
  assert.ok(list.paystackDeposits.some((d) => d.id === deposit.id));

  const result = await held.resolvePaystackDeposit(admin.id, deposit.id, 'credit_wallet', 'Customer confirmed, crediting after review');
  assert.equal(result.credited, 600000);
  w = await walletOf(user.id);
  assert.equal(Number(w.available_balance), 5100000);
  assert.equal(Number(w.funding_hold_balance), 0);
  await assert.rejects(held.resolvePaystackDeposit(admin.id, deposit.id, 'credit_wallet', 'Trying to credit it a second time'), { status: 409 });
});

it('a transfer to an unknown account is held with no customer and can only be recorded as returned', async () => {
  const admin = await makeUser('admin2', { role: 'admin' });
  const event = transferArrives({ to: '9999999999', amount: 250000, customer: { customer_code: 'CUS_nobody' } });
  await funding.processWebhookEvent(event);
  const { rows: [deposit] } = await db.query('SELECT * FROM paystack_deposits WHERE reference=$1', [event.data.reference]);
  assert.equal(deposit.status, 'manual_review');
  assert.equal(deposit.user_id, null);
  assert.equal(deposit.failure_reason, 'unmatched_account');
  await assert.rejects(held.resolvePaystackDeposit(admin.id, deposit.id, 'credit_wallet', 'Should not be creditable at all'), { code: 'NO_CUSTOMER' });
  const result = await held.resolvePaystackDeposit(admin.id, deposit.id, 'returned_externally', 'Returned to the sender by bank transfer');
  assert.equal(result.status, 'returned');
});

it('a transfer whose Paystack customer is not the account owner is held, not credited', async () => {
  const owner = await userWithAccount('owner');
  const other = await userWithAccount('other');
  await funding.processWebhookEvent(transferArrives({ to: owner.account.account_number, amount: 300000, customer: { customer_code: other.account.customer_code } }));
  assert.equal(Number((await walletOf(owner.id)).available_balance), 0);
  assert.equal(Number((await walletOf(owner.id)).funding_hold_balance), 300000);
  assert.equal(Number((await walletOf(other.id)).available_balance), 0);
  assert.equal((await depositsOf(owner.id))[0].failure_reason, 'customer_mismatch');
});

it('only verified, successful dedicated-account payments count; an unreachable Paystack means retry', async () => {
  const user = await userWithAccount('verify');
  // Paystack says the payment did not succeed / was a card payment: nothing happens.
  await funding.processWebhookEvent(transferArrives({ to: user.account.account_number, amount: 200000, status: 'failed', customer: { customer_code: user.account.customer_code } }));
  const card = transferArrives({ to: user.account.account_number, amount: 200000, customer: { customer_code: user.account.customer_code } });
  ps.transactions.get(card.data.reference).channel = 'card';
  ps.transactions.get(card.data.reference).authorization.channel = 'card';
  await funding.processDeposit(card.data.reference);
  assert.equal(Number((await walletOf(user.id)).available_balance), 0);
  assert.equal((await depositsOf(user.id)).length, 0);

  // Paystack can't be reached: the webhook fails (so Paystack retries) and nothing is credited...
  const event = transferArrives({ to: user.account.account_number, amount: 200000, customer: { customer_code: user.account.customer_code } });
  ps.verifyDown = true;
  await assert.rejects(funding.processWebhookEvent(event));
  ps.verifyDown = false;
  assert.equal(Number((await walletOf(user.id)).available_balance), 0);
  // ...and the retry credits it once.
  await funding.processWebhookEvent(event);
  assert.equal(Number((await walletOf(user.id)).available_balance), 200000);
});

it('a deposit whose webhook never arrives is found by listing the customer\'s payments, and credited once', async () => {
  const user = await userWithAccount('nohook');
  const customer = { customer_code: user.account.customer_code, email: user.email };
  transferArrives({ to: user.account.account_number, amount: 3000000, customer });     // no webhook sent
  transferArrives({ to: user.account.account_number, amount: 100000, customer });
  const card = transferArrives({ to: user.account.account_number, amount: 999900, customer, channel: 'card' });
  assert.ok(card);
  const first = await funding.requestRequery(user.id);
  assert.equal(first.recorded, 2);                                                      // the card payment is ignored
  assert.equal(Number((await walletOf(user.id)).available_balance), 3100000);
  // Checking again (another tick, the job, a late webhook) never credits twice.
  await db.query('UPDATE paystack_accounts SET last_checked_at=NULL WHERE user_id=$1', [user.id]);
  assert.equal((await funding.requestRequery(user.id)).recorded, 0);
  await db.query('UPDATE paystack_accounts SET last_checked_at=NULL WHERE user_id=$1', [user.id]);
  await funding.reconcile();
  assert.equal(Number((await walletOf(user.id)).available_balance), 3100000);
  assert.equal((await depositsOf(user.id)).length, 2);
  // And it is rate-limited: an immediate second look does not call Paystack again.
  assert.equal((await funding.requestRequery(user.id)).recorded, 0);
});

it('opening Home finds a transfer made any time, without marking the account as recently used', async () => {
  const user = await userWithAccount('anytime');
  transferArrives({ to: user.account.account_number, amount: 250000, customer: { customer_code: user.account.customer_code } });
  const before = (await accountRow(user.id)).last_intent_at;
  assert.equal((await funding.checkForDeposits(user.id)).recorded, 1);
  assert.equal(Number((await walletOf(user.id)).available_balance), 250000);
  assert.equal(String((await accountRow(user.id)).last_intent_at), String(before));
  const noAccount = await makeUser('noaccount');
  assert.deepEqual(await funding.checkForDeposits(noAccount.id), { recorded: 0 });
});

// ---- Amount screen, requery and the Fund Wallet data ---------------------------------------------------
it('the amount screen enforces ₦1,000–₦50,000 and the room left under the wallet cap', async () => {
  const user = await userWithAccount('intent');
  await db.query('UPDATE wallets SET available_balance=4500000 WHERE user_id=$1', [user.id]);
  await assert.rejects(funding.fundingIntent(user.id, 1000000), { code: 'WALLET_LIMIT_EXCEEDED' });
  await assert.rejects(funding.fundingIntent(user.id, 50000), { code: 'DEPOSIT_AMOUNT_INVALID' });
  await assert.rejects(funding.fundingIntent(user.id, 100050), { code: 'DEPOSIT_AMOUNT_INVALID' });
  const ok = await funding.fundingIntent(user.id, 500000);
  assert.equal(ok.room, 500000);
  assert.equal(ok.account.accountNumber, user.account.account_number);
  assert.ok((await accountRow(user.id)).last_intent_at);

  // Add money with no amount (the normal case now): just the account and the room left.
  const open = await funding.fundingIntent(user.id);
  assert.equal(open.amount, null);
  assert.equal(open.room, 500000);
  assert.equal(open.maxBalance, 5000000);
  assert.equal(open.account.accountNumber, user.account.account_number);

  const notReady = await makeUser('notready', { phone: false });
  await assert.rejects(funding.fundingIntent(notReady.id, 500000), (error) => error.code === 'ACCOUNT_NOT_READY' && error.details.needsPhone === true);

  const view = await wallets.getWallet(user.id);
  assert.equal(view.fundingProvider, 'paystack');
  assert.deepEqual(view.fundingLimits, { minDeposit: 100000, maxDeposit: 5000000, maxBalance: 5000000, room: 500000 });
  await assert.rejects(wallets.startWalletFunding(user.id, 500000), { code: 'FUNDING_MOVED' });   // no Flutterwave top-ups now
});

it('"I\'ve sent the money" requeries the account at most once every 10 minutes', async () => {
  const user = await userWithAccount('requery');
  const before = ps.requeries.length;
  assert.equal((await funding.requestRequery(user.id)).requeried, true);
  assert.equal((await funding.requestRequery(user.id)).requeried, false);
  assert.equal(ps.requeries.length, before + 1);
  const sent = ps.requeries[ps.requeries.length - 1];
  assert.equal(sent.account_number, user.account.account_number);
  assert.equal(sent.provider_slug, 'test-bank');
  assert.match(sent.date, /^\d{4}-\d{2}-\d{2}$/);
});

// ---- The real webhook endpoint ----------------------------------------------------------------------
it('the webhook endpoint accepts only correctly signed bodies', async () => {
  const user = await userWithAccount('http');
  const event = transferArrives({ to: user.account.account_number, amount: 410000, customer: { customer_code: user.account.customer_code } });
  const raw = JSON.stringify(event);
  const post = (signature) => realFetch(`${baseUrl}/api/webhooks/paystack`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signature, 'X-Forwarded-For': `10.9.${txCounter % 250}.1` }, body: raw,
  });
  assert.equal((await post('not-a-signature')).status, 401);
  assert.equal((await post(crypto.createHmac('sha512', 'wrong-key').update(raw).digest('hex'))).status, 401);
  assert.equal(Number((await walletOf(user.id)).available_balance), 0);
  assert.equal((await post(crypto.createHmac('sha512', SECRET).update(raw).digest('hex'))).status, 200);
  assert.equal(Number((await walletOf(user.id)).available_balance), 410000);
});

it('admins cannot resolve their own held top-up', async () => {
  const admin = await makeUser('selfadmin', { role: 'admin' });
  await funding.setupAccount(admin.id, {});
  await waitFor(async () => (await accountRow(admin.id)).status === 'requested');
  await funding.processWebhookEvent({ event: 'dedicatedaccount.assign.success', data: paystackCreatesAccount(admin.email) });
  const row = await accountRow(admin.id);
  await db.query('UPDATE wallets SET available_balance=5000000 WHERE user_id=$1', [admin.id]);
  await funding.processWebhookEvent(transferArrives({ to: row.account_number, amount: 100000, customer: { customer_code: row.customer_code } }));
  const [deposit] = await depositsOf(admin.id);
  const guard = require('../src/middleware/noSelfReview')('paystack_deposit');
  const error = await new Promise((resolve) => guard({ params: { id: deposit.id }, user: { id: admin.id } }, {}, resolve));
  assert.equal(error && error.code, 'SELF_REVIEW');
});

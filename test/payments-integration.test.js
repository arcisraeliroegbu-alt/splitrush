// End-to-end money tests against a THROWAWAY PostgreSQL database built from db/schema.sql.
// Flutterwave is simulated at the fetch() level, so the real services, SQL, locks and webhook
// handler are exercised. Skipped automatically when no PostgreSQL server is reachable.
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
const TEST_DB = `splitrush_test_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let wallet; let payments; let pool;

// ---- Simulated Flutterwave ----------------------------------------------------------------------
const flw = { counter: 0, transactions: new Map(), transfers: new Map(), sentTransfers: [] };
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
async function fakeFetch(url, options = {}) {
  const u = new URL(url);
  const route = u.pathname.replace(/^\/v3/, '');
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : {};
  if (method === 'POST' && route === '/virtual-account-numbers') {
    flw.counter += 1;
    return json(200, {
      status: 'success',
      data: {
        response_code: '02', flw_ref: `FLW-${flw.counter}`, order_ref: `URF-${flw.counter}`,
        account_number: String(9000000000 + flw.counter), bank_name: 'Test MFB',
        created_at: '2026-06-10 17:48:49', expiry_date: '2026-06-10 18:48:49',
        note: 'Please make a bank transfer to Tester FLW', amount: (body.amount + 2).toFixed(2),  // fee-inclusive quote
      },
    });
  }
  let match = route.match(/^\/transactions\/(\d+)\/verify$/);
  if (match) {
    const tx = [...flw.transactions.values()].find((t) => String(t.id) === match[1]);
    return tx ? json(200, { status: 'success', data: tx }) : json(404, { status: 'error', message: 'No transaction found' });
  }
  if (route === '/transactions/verify_by_reference') {
    const tx = flw.transactions.get(u.searchParams.get('tx_ref'));
    return tx ? json(200, { status: 'success', data: tx }) : json(404, { status: 'error', message: 'No transaction was found' });
  }
  match = route.match(/^\/transfers\/(\d+)$/);
  if (match && method === 'GET') {
    const transfer = flw.transfers.get(match[1]);
    return transfer ? json(200, { status: 'success', data: transfer }) : json(404, { status: 'error' });
  }
  if (route === '/transfers' && method === 'POST') {
    flw.counter += 1;
    const transfer = { id: 70000 + flw.counter, reference: body.reference, amount: body.amount, currency: body.currency, status: 'NEW' };
    flw.transfers.set(String(transfer.id), transfer);
    flw.sentTransfers.push(body);
    return json(200, { status: 'success', data: transfer });
  }
  return json(404, { status: 'error', message: `unmocked ${method} ${route}` });
}
let txCounter = 1000;
function customerPays(txRef, nairaAmount, extra = {}) {
  txCounter += 1;
  const tx = { id: txCounter, tx_ref: txRef, flw_ref: `FLWREF-${txCounter}`, amount: nairaAmount, currency: 'NGN',
    status: 'successful', created_at: new Date().toISOString(), app_fee: 0, ...extra };
  flw.transactions.set(txRef, tx);
  return tx;
}
const chargeWebhook = (tx) => payments.processWebhook({ event: 'charge.completed', data: { id: tx.id, tx_ref: tx.tx_ref, status: 'successful' } });

// ---- Fixtures -------------------------------------------------------------------------------------
async function makeUser(label) {
  const { rows: [user] } = await db.query(
    `INSERT INTO users(email,full_name,role,email_verified) VALUES ($1,$2,'user',true) RETURNING id`,
    [`${label}-${crypto.randomBytes(3).toString('hex')}@example.com`, `${label} Tester`]);
  await db.query(`INSERT INTO wallets(user_id) VALUES ($1)`, [user.id]);
  return user.id;
}
async function giveBalance(userId, kobo) {
  await db.query('UPDATE wallets SET available_balance=available_balance+$2 WHERE user_id=$1', [userId, kobo]);
}
async function makeListing({ price = 500000, seats = 3, status = 'active' } = {}) {
  const owner = await makeUser('owner');
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [owner]);
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed)
     VALUES ($1,$1,'active','approved',true) RETURNING id`, [`svc-${crypto.randomBytes(4).toString('hex')}`]);
  const { rows: [listing] } = await db.query(
    `INSERT INTO subscriptions(owner_id,service_id,title,plan_price,total_seats,status,approval_status)
     VALUES ($1,$2,'Test plan',$3,$4,$5,'approved') RETURNING id`, [owner, service.id, price, seats, status]);
  return listing.id;
}
const walletOf = async (userId) => (await db.query('SELECT * FROM wallets WHERE user_id=$1', [userId])).rows[0];
const liveMemberships = async (listingId) => Number((await db.query(
  `SELECT count(*) n FROM memberships WHERE subscription_id=$1 AND status IN ('pending_invitation','active')`, [listingId])).rows[0].n);

// ---- Setup / teardown ----------------------------------------------------------------------------
test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[payments-integration] skipped: ${error.message}`);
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

  process.env.FLW_SECRET_KEY = 'test-secret';
  process.env.FLW_SECRET_HASH = 'test-hash';
  delete process.env.FLW_DYNAMIC_VA_EXPIRES_SECONDS;
  process.env.WALLET_CHECKOUT_ENABLED = 'true';
  process.env.FLW_PAYOUT_SPENDING_ENABLED = 'false';
  global.fetch = fakeFetch;
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
  payments = require('../src/services/paymentService');
});

test.after(async () => {
  if (pool) await pool.end();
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

// ---- Wallet funding -------------------------------------------------------------------------------
it('dynamic-account deposit is credited once, after verification, even for duplicate webhooks', async () => {
  const user = await makeUser('fund');
  const deposit = await wallet.startWalletFunding(user, 500000);
  assert.equal(deposit.status, 'pending');
  assert.equal(deposit.providerAmount, 500200);              // Flutterwave's fee-inclusive quote
  assert.equal(deposit.accountName, null);                   // not in the documented response, not invented
  assert.match(deposit.instructions, /bank transfer/);
  assert.equal((await walletOf(user)).available_balance, 0);  // nothing credited before payment

  const tx = customerPays(deposit.reference, 5002);
  assert.deepEqual(await chargeWebhook(tx), { duplicate: false });
  assert.deepEqual(await chargeWebhook(tx), { duplicate: true });          // replayed webhook
  await wallet.processWalletFundingWebhook({ id: tx.id, tx_ref: tx.tx_ref }); // and a direct retry
  const w = await walletOf(user);
  assert.equal(w.available_balance, 500000);                // credited the deposit, not the fee
  const { rows } = await db.query(`SELECT * FROM wallet_transactions WHERE user_id=$1 AND type='funding'`, [user]);
  assert.equal(rows.length, 1);
  const { rows: ledgerRows } = await db.query(`SELECT * FROM financial_ledger WHERE transaction_type='wallet_funding' AND reference_id=$1`, [w.id]);
  assert.equal(ledgerRows.length, 1);
});

it('deposit limits and the ₦50,000 wallet cap are enforced on the server', async () => {
  const user = await makeUser('limits');
  await assert.rejects(wallet.startWalletFunding(user, 99900), /between ₦1,000 and ₦20,000/);
  await assert.rejects(wallet.startWalletFunding(user, 2000100), /between ₦1,000 and ₦20,000/);
  await giveBalance(user, 4500000);
  await assert.rejects(wallet.startWalletFunding(user, 1000000), (e) => e.code === 'WALLET_LIMIT_EXCEEDED');
  await wallet.startWalletFunding(user, 500000);              // exactly ₦50,000 is allowed
  await assert.rejects(wallet.startWalletFunding(user, 100000), (e) => e.code === 'WALLET_LIMIT_EXCEEDED'); // pending deposit reserves capacity
});

it('concurrent deposits cannot together exceed the wallet cap', async () => {
  const user = await makeUser('concurrent-fund');
  await giveBalance(user, 3500000);
  const results = await Promise.allSettled([wallet.startWalletFunding(user, 1500000), wallet.startWalletFunding(user, 1500000)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

it('a transfer that arrives after cancellation is still credited', async () => {
  const user = await makeUser('late');
  const deposit = await wallet.startWalletFunding(user, 200000);
  await wallet.cancelWalletFunding(user, deposit.id);
  const tx = customerPays(deposit.reference, 2000, { created_at: new Date(Date.now() + 1000).toISOString() });
  await chargeWebhook(tx);
  assert.equal((await walletOf(user)).available_balance, 200000);
  const { rows: [row] } = await db.query(`SELECT description FROM wallet_transactions WHERE user_id=$1 AND type='funding'`, [user]);
  assert.match(row.description, /after the account expired or was cancelled/);
});

it('a wrong amount is held for review instead of being credited', async () => {
  const user = await makeUser('mismatch');
  const deposit = await wallet.startWalletFunding(user, 200000);
  await chargeWebhook(customerPays(deposit.reference, 3000));
  const w = await walletOf(user);
  assert.equal(w.available_balance, 0);
  assert.equal(w.funding_hold_balance, 300000);
  assert.equal((await wallet.getWalletFundingStatus(user, deposit.id)).status, 'manual_review');
});

it('an unverified or unknown deposit changes nothing', async () => {
  const user = await makeUser('unverified');
  const deposit = await wallet.startWalletFunding(user, 200000);
  // Webhook claims success, but Flutterwave has no such transaction.
  await payments.processWebhook({ event: 'charge.completed', data: { id: 999999, tx_ref: deposit.reference, status: 'successful' } });
  assert.equal((await walletOf(user)).available_balance, 0);
});

// ---- Wallet checkout ------------------------------------------------------------------------------
it('wallet checkout charges seat + 10% fee, creates the membership and records the fee', async () => {
  const listing = await makeListing({ price: 500000 });
  const user = await makeUser('buyer');
  await giveBalance(user, 1000000);
  const result = await wallet.payWithWallet(user, listing, undefined, true);
  assert.equal(result.status, 'successful');
  assert.equal((await walletOf(user)).available_balance, 450000);
  const { rows: [payment] } = await db.query('SELECT * FROM payments WHERE id=$1', [result.paymentId]);
  assert.equal(payment.amount, 550000);
  assert.equal(payment.platform_fee, 50000);
  assert.equal(payment.seat_price, 500000);
  assert.equal(await liveMemberships(listing), 1);
  const { rows: commission } = await db.query(`SELECT amount FROM financial_ledger WHERE transaction_type='commission' AND reference_id=$1`, [payment.id]);
  assert.equal(commission[0].amount, 50000);
  // The same customer cannot buy the same membership twice.
  await assert.rejects(wallet.payWithWallet(user, listing, undefined, true), /already have a membership/);
  assert.equal((await walletOf(user)).available_balance, 450000);
});

it('insufficient balance is refused and leaves no seat held', async () => {
  const listing = await makeListing({ price: 500000 });
  const user = await makeUser('poor');
  await giveBalance(user, 100000);
  await assert.rejects(wallet.payWithWallet(user, listing, undefined, true), (e) => e.code === 'INSUFFICIENT_FUNDS');
  const { rows: [r] } = await db.query(`SELECT count(*) n FROM seat_reservations WHERE subscription_id=$1`, [listing]);
  assert.equal(Number(r.n), 0);
});

it('terms must be accepted on the server', async () => {
  const listing = await makeListing();
  const user = await makeUser('terms');
  await giveBalance(user, 1000000);
  await assert.rejects(wallet.payWithWallet(user, listing, undefined, false), /Accept the subscription sharing terms/);
});

it('an inactive listing cannot be joined', async () => {
  const listing = await makeListing({ status: 'paused' });
  const user = await makeUser('paused');
  await giveBalance(user, 1000000);
  await assert.rejects(wallet.payWithWallet(user, listing, undefined, true), /not available/);
});

it('the final seat is sold exactly once under concurrent purchases', async () => {
  const listing = await makeListing({ price: 500000, seats: 1 });
  const buyers = await Promise.all([makeUser('race-a'), makeUser('race-b'), makeUser('race-c')]);
  await Promise.all(buyers.map((b) => giveBalance(b, 1000000)));
  const results = await Promise.allSettled(buyers.map((b) => wallet.payWithWallet(b, listing, undefined, true)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await liveMemberships(listing), 1);
  const balances = await Promise.all(buyers.map(async (b) => (await walletOf(b)).available_balance));
  assert.deepEqual(balances.sort(), [1000000, 1000000, 450000].sort());   // losers were not charged
});

it('concurrent spending can never drive a wallet negative', async () => {
  const [listingA, listingB] = await Promise.all([makeListing({ price: 500000 }), makeListing({ price: 500000 })]);
  const user = await makeUser('double-spend');
  await giveBalance(user, 600000);                         // enough for one ₦5,500 checkout only
  const results = await Promise.allSettled([
    wallet.payWithWallet(user, listingA, undefined, true),
    wallet.payWithWallet(user, listingB, undefined, true),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await walletOf(user)).available_balance, 50000);
});

// ---- Bank-transfer checkout -----------------------------------------------------------------------
it('bank-transfer checkout activates the membership only after verified payment', async () => {
  const listing = await makeListing({ price: 500000 });
  const user = await makeUser('transfer');
  const checkout = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  assert.equal(checkout.amount, 550000);
  assert.equal(checkout.providerAmount, 550200);
  assert.ok(new Date(checkout.expiresAt) > new Date());
  assert.equal(await liveMemberships(listing), 0);
  // Re-opening checkout returns the same account instead of holding a second seat.
  const again = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  assert.equal(again.paymentId, checkout.paymentId);
  assert.equal(again.resumed, true);

  await chargeWebhook(customerPays(checkout.reference, 5502));
  const status = await payments.getStatus(user, checkout.paymentId);
  assert.equal(status.status, 'successful');
  assert.equal(await liveMemberships(listing), 1);
});

it('a tampered amount is flagged and never activates a membership', async () => {
  const listing = await makeListing({ price: 500000 });
  const user = await makeUser('tamper');
  const checkout = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  await chargeWebhook(customerPays(checkout.reference, 100));
  assert.equal((await payments.getStatus(user, checkout.paymentId)).status, 'flagged');
  assert.equal(await liveMemberships(listing), 0);
});

it('a late transfer for a seat that was sold meanwhile goes to the payer’s wallet', async () => {
  const listing = await makeListing({ price: 500000, seats: 1 });
  const late = await makeUser('late-payer');
  const checkout = await wallet.startDynamicBankTransfer(late, listing, undefined, true);
  await wallet.cancelBankTransfer(late, checkout.paymentId);    // seat released
  const other = await makeUser('fast-payer');
  await giveBalance(other, 1000000);
  await wallet.payWithWallet(other, listing, undefined, true);  // seat taken
  await chargeWebhook(customerPays(checkout.reference, 5500));  // money arrives anyway
  assert.equal((await payments.getStatus(late, checkout.paymentId)).status, 'refunded');
  assert.equal((await walletOf(late)).available_balance, 550000);
  assert.equal(await liveMemberships(listing), 1);              // never oversold
});

it('a late transfer after cancellation still gets the seat if one is free', async () => {
  const listing = await makeListing({ price: 500000, seats: 2 });
  const user = await makeUser('late-seat');
  const checkout = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  await wallet.cancelBankTransfer(user, checkout.paymentId);
  await chargeWebhook(customerPays(checkout.reference, 5500));
  assert.equal((await payments.getStatus(user, checkout.paymentId)).status, 'successful');
  assert.equal(await liveMemberships(listing), 1);
});

it('a failed provider call releases the seat and records nothing as paid', async () => {
  const listing = await makeListing({ price: 500000, seats: 1 });
  const user = await makeUser('provider-down');
  const saved = global.fetch;
  global.fetch = async () => json(400, { status: 'error', message: 'Bad request' });
  try {
    await assert.rejects(wallet.startDynamicBankTransfer(user, listing, undefined, true));
  } finally {
    global.fetch = saved;
  }
  const { rows: [p] } = await db.query('SELECT status FROM payments WHERE user_id=$1', [user]);
  assert.equal(p.status, 'failed');
  const { rows: [r] } = await db.query(`SELECT count(*) n FROM seat_reservations WHERE subscription_id=$1 AND status IN ('active','pending_payment_hold')`, [listing]);
  assert.equal(Number(r.n), 0);
});

// ---- Payout Subaccount deposits -------------------------------------------------------------------
async function makeSubaccount(userId, accountNumber) {
  await db.query(
    `INSERT INTO flutterwave_payout_subaccounts(user_id,provider_id,account_reference,barter_id,account_name,account_number,bank_name,status)
     VALUES ($1,$2,$3,$4,'Tester',$5,'Test MFB','active')`,
    [userId, `p-${accountNumber}`, `PSA-${accountNumber}`, `barter-${accountNumber}`, accountNumber]);
}

it('a dedicated-account deposit is verified, held as settling, then credited after a verified sweep', async () => {
  const user = await makeUser('psa');
  await makeSubaccount(user, '7000000001');
  flw.transfers.set('5551', { id: 5551, reference: 'PSA_abc123', amount: 3000, currency: 'NGN', status: 'SUCCESSFUL' });
  const event = { event: 'transfer.completed', data: { id: 5551, reference: 'PSA_abc123', account_number: '7000000001', amount: 3000, currency: 'NGN', status: 'SUCCESSFUL', narration: 'WALLET FUNDING' } };
  await payments.processWebhook(event);
  let w = await walletOf(user);
  assert.equal(w.available_balance, 0);                     // not spendable while in the subaccount
  assert.equal(w.funding_hold_balance, 300000);
  assert.equal((await wallet.getWallet(user)).settlingBalance, 300000);

  process.env.FLW_PAYOUT_SPENDING_ENABLED = 'true';
  process.env.FLW_MERCHANT_ID = 'MERCHANT-1';
  try {
    await wallet.reconcileWalletFunding();                  // starts the sweep
    const sweep = flw.sentTransfers.at(-1);
    assert.equal(sweep.debit_subaccount, 'PSA-7000000001');
    assert.equal(sweep.account_number, 'MERCHANT-1');
    const { rows: [funding] } = await db.query(`SELECT * FROM payout_subaccount_fundings WHERE provider_transfer_id='5551'`);
    assert.equal(funding.status, 'sweeping');
    assert.equal((await walletOf(user)).available_balance, 0);   // queued is not completed

    const transfer = flw.transfers.get(funding.sweep_transfer_id);
    transfer.status = 'SUCCESSFUL';
    await payments.processWebhook({ event: 'transfer.completed', data: { id: transfer.id, reference: transfer.reference, status: 'SUCCESSFUL' } });
    w = await walletOf(user);
    assert.equal(w.available_balance, 300000);
    assert.equal(w.funding_hold_balance, 0);
    await payments.processWebhook({ event: 'transfer.completed', data: { id: transfer.id, reference: transfer.reference, status: 'SUCCESSFUL' } });
    assert.equal((await walletOf(user)).available_balance, 300000);   // duplicate changes nothing
  } finally {
    process.env.FLW_PAYOUT_SPENDING_ENABLED = 'false';
    delete process.env.FLW_MERCHANT_ID;
  }
});

it('an unmatched or out-of-range dedicated-account deposit goes to manual review', async () => {
  flw.transfers.set('5552', { id: 5552, reference: 'PSA_unknown', amount: 3000, currency: 'NGN', status: 'SUCCESSFUL' });
  await payments.processWebhook({ event: 'transfer.completed', data: { id: 5552, reference: 'PSA_unknown', account_number: '0000000000', amount: 3000, currency: 'NGN', status: 'SUCCESSFUL' } });
  let { rows: [funding] } = await db.query(`SELECT status,failure_reason FROM payout_subaccount_fundings WHERE provider_transfer_id='5552'`);
  assert.deepEqual(funding, { status: 'manual_review', failure_reason: 'unmatched_subaccount' });

  const user = await makeUser('psa-big');
  await makeSubaccount(user, '7000000002');
  flw.transfers.set('5553', { id: 5553, reference: 'PSA_big', amount: 25000, currency: 'NGN', status: 'SUCCESSFUL' });
  await payments.processWebhook({ event: 'transfer.completed', data: { id: 5553, reference: 'PSA_big', account_number: '7000000002', amount: 25000, currency: 'NGN', status: 'SUCCESSFUL' } });
  ({ rows: [funding] } = await db.query(`SELECT status,failure_reason FROM payout_subaccount_fundings WHERE provider_transfer_id='5553'`));
  assert.deepEqual(funding, { status: 'manual_review', failure_reason: 'deposit_out_of_range' });
  assert.equal((await walletOf(user)).available_balance, 0);
});

// ---- Transfers held for review, resolved by an admin ------------------------------------------------
const held = () => require('../src/services/heldTransferService');
const ledgerRows = async (type) => (await db.query('SELECT amount, debit_account, credit_account FROM financial_ledger WHERE transaction_type=$1', [type])).rows;
const notes = async (userId, type) => (await db.query('SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND type=$2', [userId, type])).rows[0].n;

it('a flagged seat payment tells the customer and stays held until an admin credits the verified amount', async () => {
  const listing = await makeListing({ price: 500000 });
  const user = await makeUser('flagged');
  const admin = await makeUser('admin-resolver');
  const checkout = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  await chargeWebhook(customerPays(checkout.reference, 4000));            // wrong amount
  const { rows: [p] } = await db.query('SELECT status, received_amount FROM payments WHERE id=$1', [checkout.paymentId]);
  assert.deepEqual(p, { status: 'flagged', received_amount: 400000 });
  assert.equal(await notes(user, 'payment_review'), 1, 'the customer is told straight away');
  assert.equal((await walletOf(user)).available_balance, 0, 'nothing credited before review');
  const list = await held().listHeld();
  assert.ok(list.payments.some((x) => x.id === checkout.paymentId));

  const result = await held().resolvePayment(admin, checkout.paymentId, 'credit_wallet', 'Customer paid the wrong amount by mistake');
  assert.equal(result.credited, 400000, 'the amount Flutterwave verified, never a typed one');
  assert.equal((await walletOf(user)).available_balance, 400000);
  const { rows: [after] } = await db.query('SELECT status, resolution, resolved_by, needs_manual_review FROM payments WHERE id=$1', [checkout.paymentId]);
  assert.deepEqual(after, { status: 'refunded', resolution: 'credited_to_wallet', resolved_by: admin, needs_manual_review: false });
  assert.ok((await ledgerRows('flagged_payment_credited')).some((r) => r.amount === 400000 && r.credit_account === 'held_customer_funds'));
  assert.equal(await notes(user, 'payment_review_resolved'), 1);
  await assert.rejects(held().resolvePayment(admin, checkout.paymentId, 'credit_wallet', 'Trying to credit it twice'), /not waiting for review|already/);
  assert.equal((await walletOf(user)).available_balance, 400000, 'never credited twice');
  assert.equal(await liveMemberships(listing), 0);
});

it('crediting a flagged payment needs a fresh Flutterwave confirmation; returned-outside credits nothing', async () => {
  const listing = await makeListing({ price: 500000 });
  const user = await makeUser('flagged-2');
  const admin = await makeUser('admin-resolver-2');
  const checkout = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  await chargeWebhook(customerPays(checkout.reference, 9000));
  const realFetch = global.fetch;
  global.fetch = async (url, options) => (String(url).includes('verify_by_reference') ? Promise.reject(new Error('network down')) : realFetch(url, options));
  try {
    await assert.rejects(held().resolvePayment(admin, checkout.paymentId, 'credit_wallet', 'Credit while Flutterwave is down'), (e) => e.code === 'VERIFY_UNCERTAIN');
  } finally { global.fetch = realFetch; }
  assert.equal((await db.query('SELECT status FROM payments WHERE id=$1', [checkout.paymentId])).rows[0].status, 'flagged', 'nothing changed');
  await held().resolvePayment(admin, checkout.paymentId, 'returned_externally', 'Refunded to the customer bank by Flutterwave support');
  assert.equal((await walletOf(user)).available_balance, 0);
  assert.equal((await db.query('SELECT resolution FROM payments WHERE id=$1', [checkout.paymentId])).rows[0].resolution, 'returned_externally');
});

it('a wallet top-up held for review moves from the review hold to the wallet (or out) when an admin decides', async () => {
  const user = await makeUser('held-topup');
  const admin = await makeUser('admin-resolver-3');
  const first = await wallet.startWalletFunding(user, 500000);
  await chargeWebhook(customerPays(first.reference, 4000));               // 4,000 instead of 5,000
  let w = await walletOf(user);
  assert.equal(w.funding_hold_balance, 400000);
  assert.equal(w.available_balance, 0);
  await held().resolveDeposit(admin, first.id, 'credit_wallet', 'Customer underpaid, crediting what arrived');
  w = await walletOf(user);
  assert.equal(w.funding_hold_balance, 0);
  assert.equal(w.available_balance, 400000);
  assert.equal((await db.query('SELECT status FROM wallet_funding_attempts WHERE id=$1', [first.id])).rows[0].status, 'successful');

  const second = await wallet.startWalletFunding(user, 500000);
  await chargeWebhook(customerPays(second.reference, 3000));
  assert.equal((await walletOf(user)).funding_hold_balance, 300000);
  await held().resolveDeposit(admin, second.id, 'returned_externally', 'Sent back to the customer bank by support');
  w = await walletOf(user);
  assert.equal(w.funding_hold_balance, 0);
  assert.equal(w.available_balance, 400000, 'nothing credited');
  assert.equal((await db.query('SELECT status FROM wallet_funding_attempts WHERE id=$1', [second.id])).rows[0].status, 'returned');
  assert.ok((await ledgerRows('wallet_funding_returned')).some((r) => r.amount === 300000 && r.debit_account === 'held_customer_funds'));
  await assert.rejects(held().resolveDeposit(admin, second.id, 'credit_wallet', 'Trying again after it was returned'), /not waiting for review/);
});

it('a credited deposit keeps what Flutterwave reported (paid amount and fee)', async () => {
  const user = await makeUser('fee-record');
  const deposit = await wallet.startWalletFunding(user, 500000);
  await chargeWebhook(customerPays(deposit.reference, 5002, { app_fee: 2 }));
  const { rows: [a] } = await db.query('SELECT status, provider_paid_amount, provider_fee FROM wallet_funding_attempts WHERE id=$1', [deposit.id]);
  assert.deepEqual(a, { status: 'successful', provider_paid_amount: 500200, provider_fee: 200 });
  assert.equal((await walletOf(user)).available_balance, 500000, 'the wallet gets the deposit asked for');
});

// ---- Reconciliation: newest/still-payable first, with back-off --------------------------------------
it('wallet reconciliation reaches a new deposit with a missed webhook even behind 120 dead ones, and backs off', async () => {
  const user = await makeUser('reconcile');
  const { rows: [w] } = await db.query('SELECT id FROM wallets WHERE user_id=$1', [user]);
  await db.query(
    `INSERT INTO wallet_funding_attempts(user_id,wallet_id,tx_ref,amount,status,account_number,bank_name,expires_at,created_at)
     SELECT $1,$2,'WFD-dead-'||g||'-'||$3,100000,'expired','1234567890','Test MFB',now()-interval '23 hours',now()-interval '1 day'
       FROM generate_series(1,120) g`, [user, w.id, crypto.randomBytes(3).toString('hex')]);
  const fresh = await wallet.startWalletFunding(user, 500000);
  await db.query(`UPDATE wallet_funding_attempts SET created_at=now()-interval '3 minutes' WHERE id=$1`, [fresh.id]);
  customerPays(fresh.reference, 5002);                                    // paid, but the webhook never came
  let verifyCalls = 0;
  const realFetch = global.fetch;
  global.fetch = async (url, options) => { if (String(url).includes('verify_by_reference')) verifyCalls += 1; return realFetch(url, options); };
  try {
    await wallet.reconcileWalletFunding();
    assert.equal((await walletOf(user)).available_balance, 500000, 'the newest, still-payable deposit is checked first');
    assert.ok(verifyCalls <= 100, 'one batch at most');
    verifyCalls = 0;
    await wallet.reconcileWalletFunding();
    const checkedDead = (await db.query(
      `SELECT count(*)::int n FROM wallet_funding_attempts WHERE user_id=$1 AND status='expired' AND last_reconciled_at IS NOT NULL`, [user])).rows[0].n;
    assert.ok(checkedDead >= 100, 'the dead ones are worked through over the batches');
    assert.ok(verifyCalls <= 21, `already-checked records wait (back-off); got ${verifyCalls} calls`);
  } finally { global.fetch = realFetch; }
});

// ---- Reopening a bank-transfer checkout shows the listing's own fee ----------------------------------
it('reopening a bank-transfer checkout on a profit-share listing quotes the right fee', async () => {
  const pricing = require('../src/services/pricingService');
  const listing = await makeListing({ price: 57500, seats: 5 });
  const p = pricing.calculateListingPricing({ originalPrice: 230000, sellableSeats: 5, profitBps: 2500 });
  await db.query(
    `UPDATE subscriptions SET pricing_model='profit_share', plan_price=$2, total_seats=5, sellable_seats=5, profit_bps=2500,
            original_cost=230000, gross_profit=$3, profit_fee_bps=1000, profit_fee_per_seat=$4, profit_fee_total=$5,
            net_profit=$6, selling_price=$7 WHERE id=$1`,
    [listing, p.seatPrice, p.grossProfit, p.profitFeePerSeat, p.platformFee, p.netProfit, p.sellingPrice]);
  const user = await makeUser('resume-fee');
  const first = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  assert.equal(first.amount, 63200);
  const again = await wallet.startDynamicBankTransfer(user, listing, undefined, true);
  assert.equal(again.resumed, true);
  assert.equal(again.platformFee, 5700, 'N57 (10% rounded down), not the old N57.50');
  assert.equal(again.seatPrice + again.platformFee, again.amount);
});

// ---- SEAT_BANK_TRANSFER_ENABLED=false (P1-2: wallet-only checkout) -----------------------------------
it('with seat bank transfers switched off, new transfers are refused but an open one still resumes', async () => {
  const listing = await makeListing({ price: 500000 });
  const started = await makeUser('flag-open');
  const open = await wallet.startDynamicBankTransfer(started, listing, undefined, true);
  const fresh = await makeUser('flag-new');
  const before = process.env.SEAT_BANK_TRANSFER_ENABLED;
  process.env.SEAT_BANK_TRANSFER_ENABLED = 'false';
  try {
    assert.equal((await wallet.getWallet(fresh)).bankTransferEnabled, false);
    await assert.rejects(wallet.startDynamicBankTransfer(fresh, listing, undefined, true),
      (e) => e.status === 503 && e.code === 'BANK_TRANSFER_DISABLED');
    await assert.rejects(wallet.startDynamicBankTransfer(fresh, null, undefined, true, { renewalMembershipId: crypto.randomUUID() }),
      (e) => e.status === 503 && e.code === 'BANK_TRANSFER_DISABLED', 'renewals too');
    const again = await wallet.startDynamicBankTransfer(started, listing, undefined, true);
    assert.equal(again.paymentId, open.paymentId);
    assert.equal(again.resumed, true);
    const pending = Number((await db.query(`SELECT count(*) n FROM payments WHERE user_id=$1`, [fresh])).rows[0].n);
    assert.equal(pending, 0, 'no payment row, no seat held');
  } finally {
    if (before === undefined) delete process.env.SEAT_BANK_TRANSFER_ENABLED; else process.env.SEAT_BANK_TRANSFER_ENABLED = before;
  }
  assert.equal((await wallet.getWallet(fresh)).bankTransferEnabled, true);
});

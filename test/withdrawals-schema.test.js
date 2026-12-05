// Migration 018 (design/WITHDRAWALS.md): the database itself enforces one in-flight withdrawal per user
// (W6), the shape of a Paystack withdrawal (kobo amounts, net + fee = amount, reference format), money
// movements at most once per withdrawal (release-once, §7.6) and an append-only status history.
// Runs against a THROWAWAY PostgreSQL database built from db/schema.sql (dropped afterwards).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_wdschema_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let c;

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${TEST_DB}`); } catch (error) {
    available = false; console.warn(`[withdrawals-schema] skipped: ${error.message}`); return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL); url.pathname = `/${TEST_DB}`;
  c = new Client({ connectionString: url.toString() });
  await c.connect();
  await c.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  // Running the migration again on a built schema changes nothing.
  await c.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '018_paystack_withdrawals.sql'), 'utf8'));
});
test.after(async () => {
  if (c) await c.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try { await admin.connect(); await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`); } catch { /* none */ } finally { await admin.end().catch(() => {}); }
});
const it = (name, fn) => test(name, async (t) => { if (!available) return t.skip('PostgreSQL not available'); await fn(); });

async function setup() {
  const { rows: [u] } = await c.query(`INSERT INTO users(email,full_name,role) VALUES ($1,'Ada Okafor','user') RETURNING id`, [`w-${crypto.randomBytes(3).toString('hex')}@example.com`]);
  const { rows: [w] } = await c.query('INSERT INTO wallets(user_id) VALUES ($1) RETURNING id', [u.id]);
  const { rows: [a] } = await c.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,bank_provider,recipient_code)
     VALUES ($1,'Zenith Bank','057','1000000001','ADA OKAFOR','paystack','RCP_test') RETURNING id`, [u.id]);
  return { userId: u.id, walletId: w.id, accountId: a.id };
}
const ref = () => `wd_${crypto.randomUUID()}`;
async function insert(s, extra = {}) {
  const v = { amount: 1000000, fee: 7500, net: 992500, status: 'pending', reference: ref(), recipient: 'RCP_test', ...extra };
  const { rows: [r] } = await c.query(
    `INSERT INTO wallet_withdrawals(user_id,wallet_id,withdrawal_account_id,amount,fee,net_amount,status,reference,idempotency_key,provider,recipient_code,source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'paystack',$10,'earnings') RETURNING id`,
    [s.userId, s.walletId, s.accountId, v.amount, v.fee, v.net, v.status, v.reference, crypto.randomUUID(), v.recipient]);
  return r.id;
}

it('one pending/processing withdrawal per user (W6); finished ones don\'t count', async () => {
  const s = await setup();
  const first = await insert(s);
  await assert.rejects(insert(s), /wallet_withdrawals_one_inflight/);
  await c.query(`UPDATE wallet_withdrawals SET status='processing' WHERE id=$1`, [first]);
  await assert.rejects(insert(s), /wallet_withdrawals_one_inflight/);
  await c.query(`UPDATE wallet_withdrawals SET status='successful' WHERE id=$1`, [first]);
  await insert(s);
});

it('a Paystack withdrawal must add up and use a valid reference and status', async () => {
  const s = await setup();
  await assert.rejects(insert(s, { net: 990000 }), /wallet_withdrawals_paystack_shape/, 'net + fee must equal amount');
  await assert.rejects(insert(s, { reference: 'WD-UPPER-case-reference-1234' }), /wallet_withdrawals_paystack_shape/, 'lowercase reference only');
  await assert.rejects(insert(s, { reference: 'wd_short' }), /wallet_withdrawals_paystack_shape/, '16–50 characters');
  await assert.rejects(insert(s, { status: 'pending_review' }), /wallet_withdrawals_paystack_shape/, 'old Flutterwave statuses are not allowed');
  await assert.rejects(insert(s, { recipient: null }), /wallet_withdrawals_paystack_shape/, 'recipient snapshot required');
  await assert.rejects(c.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,bank_provider) VALUES ($1,'X','057','1000000002','A B','paystack')`, [s.userId]),
  /withdrawal_accounts_paystack_recipient/, 'a Paystack payout account needs its recipient code');
});

it('each money movement of a withdrawal is recorded at most once (release-once)', async () => {
  const s = await setup();
  const id = await insert(s);
  const entry = (type) => c.query(
    `INSERT INTO financial_ledger(transaction_type,reference_type,reference_id,debit_account,credit_account,amount) VALUES ($1,'wallet_withdrawal',$2,'a','b',1000000)`, [type, id]);
  await entry('withdrawal_release');
  await assert.rejects(entry('withdrawal_release'), /financial_ledger_withdrawal_once/);
  await entry('withdrawal_reserve');
  await assert.rejects(entry('withdrawal_reserve'), /financial_ledger_withdrawal_once/);
});

it('status history is append-only', async () => {
  const s = await setup();
  const id = await insert(s);
  const { rows: [h] } = await c.query(`INSERT INTO withdrawal_status_history(withdrawal_id,from_status,to_status,source) VALUES ($1,NULL,'pending','api') RETURNING id`, [id]);
  await assert.rejects(c.query(`UPDATE withdrawal_status_history SET reason='x' WHERE id=$1`, [h.id]));
  await assert.rejects(c.query('DELETE FROM withdrawal_status_history WHERE id=$1', [h.id]));
  await assert.rejects(c.query(`INSERT INTO withdrawal_status_history(withdrawal_id,to_status,source) VALUES ($1,'x','browser')`, [id]), /source_check/);
});

it('PINs are stored per user with a non-negative attempt counter', async () => {
  const s = await setup();
  await c.query(`INSERT INTO withdrawal_pins(user_id,pin_hash) VALUES ($1,'$2a$12$hash')`, [s.userId]);
  await assert.rejects(c.query(`INSERT INTO withdrawal_pins(user_id,pin_hash) VALUES ($1,'x')`, [s.userId]), /withdrawal_pins_pkey/);
  await assert.rejects(c.query('UPDATE withdrawal_pins SET failed_attempts=-1 WHERE user_id=$1', [s.userId]), /failed_attempts_check/);
});

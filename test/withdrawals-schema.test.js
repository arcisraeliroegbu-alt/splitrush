// Migrations 018 + 019 (design/WITHDRAWALS.md v2.0, manual payouts): the database itself enforces one
// open withdrawal per user, the shape of a manual withdrawal (no fee, bank snapshot, a bank reference
// once paid, a reason when rejected or failed), the shape of older Paystack rows kept as history, money
// movements at most once per withdrawal and an append-only status history.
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
  await c.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '019_manual_withdrawals.sql'), 'utf8'));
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
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,bank_provider)
     VALUES ($1,'Zenith Bank','057','1000000001','ADA OKAFOR','paystack') RETURNING id`, [u.id]);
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

async function manual(s, extra = {}) {
  const v = { amount: 500000, fee: 0, net: 500000, status: 'requested', bankName: 'Opay', last4: '6256', bankReference: null, rejectReason: null,
    failureReason: null, failureReference: null, ...extra };
  const { rows: [r] } = await c.query(
    `INSERT INTO wallet_withdrawals(user_id,wallet_id,withdrawal_account_id,amount,fee,net_amount,status,reference,idempotency_key,provider,source,
            bank_name,bank_code,account_name,account_last4,bank_reference,reject_reason,failure_reason,failure_reference)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual','earnings',$10,'999992','IROEGBU EJIKE ISRAEL',$11,$12,$13,$14,$15) RETURNING id`,
    [s.userId, s.walletId, s.accountId, v.amount, v.fee, v.net, v.status, ref(), crypto.randomUUID(), v.bankName, v.last4,
      v.bankReference, v.rejectReason, v.failureReason, v.failureReference]);
  return r.id;
}

it('one open withdrawal per user (requested, or an older pending/processing); finished ones don\'t count', async () => {
  const s = await setup();
  const first = await manual(s);
  await assert.rejects(manual(s), /wallet_withdrawals_one_open/);
  await assert.rejects(insert(s), /wallet_withdrawals_one_open/, 'an old in-flight Paystack row counts too');
  await c.query(`UPDATE wallet_withdrawals SET status='completed', bank_reference='BANKREF123' WHERE id=$1`, [first]);
  await manual(s);
});

it('a manual withdrawal has no fee, a bank snapshot, a reference once paid and a reason when rejected or failed', async () => {
  const s = await setup();
  await assert.rejects(manual(s, { fee: 1000, net: 499000 }), /wallet_withdrawals_manual_shape/, 'no fee (M4 = A)');
  await assert.rejects(manual(s, { bankName: null }), /wallet_withdrawals_manual_shape/, 'bank snapshot required');
  await assert.rejects(manual(s, { last4: '62a6' }), /wallet_withdrawals_manual_shape/, 'last 4 digits');
  await assert.rejects(manual(s, { status: 'pending' }), /wallet_withdrawals_manual_shape/, 'only manual statuses');
  await assert.rejects(manual(s, { status: 'completed' }), /wallet_withdrawals_manual_shape/, 'completed needs the bank reference');
  await assert.rejects(manual(s, { status: 'completed', bankReference: '   ' }), /wallet_withdrawals_manual_shape/, 'not blank');
  await assert.rejects(manual(s, { status: 'rejected' }), /wallet_withdrawals_manual_shape/, 'rejected needs a reason');
  await assert.rejects(manual(s, { status: 'failed', bankReference: 'B1' }), /wallet_withdrawals_manual_shape/, 'failed needs reason and reversal reference');
  await manual(s, { status: 'rejected', rejectReason: 'Bank account issue' });
  await manual(s, { status: 'failed', bankReference: 'B1', failureReason: 'Bank returned it', failureReference: 'REV1' });
  await assert.rejects(c.query(
    `UPDATE wallet_withdrawals SET provider='stripe' WHERE user_id=$1`, [s.userId]), /wallet_withdrawals_provider_check/);
});

it('older Paystack rows keep their own shape; payout accounts no longer need a recipient code', async () => {
  const s = await setup();
  await assert.rejects(insert(s, { net: 990000 }), /wallet_withdrawals_paystack_shape/, 'net + fee must equal amount');
  await assert.rejects(insert(s, { status: 'requested' }), /wallet_withdrawals_paystack_shape/, 'manual statuses are not Paystack statuses');
  await c.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,bank_provider) VALUES ($1,'X','057','1000000002','A B','paystack')`, [s.userId]);
});

it('one waiting replacement account per user; deactivated history does not count', async () => {
  const s = await setup();
  await c.query(`UPDATE withdrawal_accounts SET is_active=true, status='verified', account_last4='0001', withdrawals_enabled_at=now() WHERE id=$1`, [s.accountId]);
  const waiting = (status = 'verified') => c.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,status,is_active,replaces_account_id,withdrawals_enabled_at,account_last4)
     VALUES ($1,'Opay','999992','8078676256','A B',$2,false,$3, now() + interval '24 hours','6256') RETURNING id`, [s.userId, status, s.accountId]);
  const { rows: [w1] } = await waiting();
  await assert.rejects(waiting('pending_review'), /withdrawal_accounts_one_waiting/);
  await c.query(`UPDATE withdrawal_accounts SET deactivated_at=now(), status='rejected' WHERE id=$1`, [w1.id]);
  await waiting('pending_review');
});

it('each money movement of a withdrawal is recorded at most once (release-once)', async () => {
  const s = await setup();
  const id = await manual(s);
  const entry = (type) => c.query(
    `INSERT INTO financial_ledger(transaction_type,reference_type,reference_id,debit_account,credit_account,amount) VALUES ($1,'wallet_withdrawal',$2,'a','b',1000000)`, [type, id]);
  await entry('withdrawal_release');
  await assert.rejects(entry('withdrawal_release'), /financial_ledger_withdrawal_once/);
  await entry('withdrawal_reserve');
  await assert.rejects(entry('withdrawal_reserve'), /financial_ledger_withdrawal_once/);
  await entry('withdrawal_failed_return');
  await assert.rejects(entry('withdrawal_failed_return'), /financial_ledger_withdrawal_once/);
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

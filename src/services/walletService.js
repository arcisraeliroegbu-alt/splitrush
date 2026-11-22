const crypto = require('crypto');
const db = require('../config/database');
const flw = require('../config/flutterwave');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { toKobo, toNaira } = require('../utils/money');
const pricing = require('./pricingService');
const seats = require('./seatService');
const membership = require('./membershipService');
const ledger = require('./ledgerService');
const { audit } = require('../utils/audit');
const { notify } = require('./notificationService');

async function ensureWallet(client, userId) {
  await client.query(
    `INSERT INTO wallets(user_id, currency) VALUES ($1,'NGN')
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]);
  const { rows: [wallet] } = await client.query('SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE', [userId]);
  if (!wallet) throw new AppError(404, 'Wallet not found');
  return wallet;
}

async function getWallet(userId) {
  const wallet = await db.withTransaction((c) => ensureWallet(c, userId));
  const { rows: [account] } = await db.query(
    `SELECT account_number, bank_name, account_name, status, tx_ref, expires_at
       FROM flutterwave_virtual_accounts
      WHERE user_id = $1 AND account_type = 'static' ORDER BY created_at DESC LIMIT 1`,
    [userId]);
  const { rows: transactions } = await db.query(
    `SELECT id, type, amount, currency, status, reference, description, flutterwave_reference, created_at
       FROM wallet_transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [userId]);
  return {
    id: wallet.id,
    currency: wallet.currency,
    availableBalance: wallet.available_balance,
    pendingBalance: wallet.pending_balance,
    reservedBalance: wallet.reserved_balance,
    virtualAccount: account || null,
    transactions,
  };
}

async function provisionStaticVirtualAccount(userId, { bvn, nin }) {
  if (!bvn && !nin) throw new AppError(422, 'A BVN or NIN is required to create a static virtual account');
  const { rows: [existing] } = await db.query(
    `SELECT * FROM flutterwave_virtual_accounts WHERE user_id = $1 AND account_type = 'static' AND status = 'active'`,
    [userId]);
  if (existing) return existing;
  const { rows: [user] } = await db.query('SELECT id, email, full_name, phone FROM users WHERE id = $1', [userId]);
  if (!user) throw new AppError(404, 'User not found');
  await db.withTransaction((c) => ensureWallet(c, userId));
  const txRef = `WAV-${crypto.randomUUID()}`;
  const data = await flw.createStaticVirtualAccount({ email: user.email, phone: user.phone, fullName: user.full_name, txRef, bvn, nin });
  const { rows: [account] } = await db.query(
    `INSERT INTO flutterwave_virtual_accounts(user_id, wallet_id, account_type, provider_account_id, account_number, bank_name, account_name, tx_ref, flw_ref, currency, status, provider_payload)
     VALUES ($1,(SELECT id FROM wallets WHERE user_id=$1),'static',$2,$3,$4,$5,$6,$7,'NGN','active',$8)
     ON CONFLICT (tx_ref) DO UPDATE SET updated_at=now() RETURNING *`,
    [userId, data.order_ref || data.flw_ref || null, data.account_number, data.bank_name, data.note || user.full_name, txRef, data.flw_ref || null, data]);
  return account;
}

async function debitJoinerWallet(client, { userId, subscriptionId, joinRequestId, idempotencyKey }) {
  const { rows: [sub] } = await client.query(
    `SELECT s.*, sv.eligibility_status, op.trust_tier FROM subscriptions s
     JOIN services sv ON sv.id=s.service_id JOIN owner_profiles op ON op.user_id=s.owner_id
     WHERE s.id=$1 FOR UPDATE OF s`,
    [subscriptionId]);
  if (!sub) throw new AppError(404, 'Listing not found');
  if (sub.status !== 'active' || sub.eligibility_status !== 'approved') throw new AppError(409, 'Listing is not available');
  if (sub.owner_id === userId) throw new AppError(403, 'You cannot join your own listing', 'SELF_DEALING');
  let reservation;
  if (sub.approval_mode === 'manual') {
    if (!joinRequestId) throw new AppError(400, 'This listing requires an approved join request');
    const { rows: [jr] } = await client.query(
      `SELECT jr.status, jr.reservation_id, r.status r_status, r.expires_at
         FROM join_requests jr JOIN seat_reservations r ON r.id=jr.reservation_id
        WHERE jr.id=$1 AND jr.user_id=$2 AND jr.subscription_id=$3 FOR UPDATE OF jr`,
      [joinRequestId, userId, subscriptionId]);
    if (!jr || jr.status !== 'approved' || jr.r_status !== 'active' || new Date(jr.expires_at) < new Date()) throw new AppError(409, 'Your approval has expired or is not valid');
    reservation = { id: jr.reservation_id, type: 'payment_hold' };
  } else {
    reservation = await seats.reserveSeat(client, { subscriptionId, userId, type: 'checkout', ttlMs: C.CHECKOUT_HOLD_MS });
  }
  const price = await pricing.getListingPrice(client, subscriptionId);
  const { fee, net } = pricing.breakdown(price.plan_price);
  await ensureWallet(client, userId);
  const { rows: [wallet] } = await client.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
  if (wallet.status !== 'active') throw new AppError(403, 'Wallet is frozen');
  if (wallet.available_balance < price.plan_price) throw new AppError(422, 'Insufficient wallet balance', 'INSUFFICIENT_FUNDS');

  const ref = `WAL-${crypto.randomUUID()}`;
  await client.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,description)
     VALUES ($1,$2,'seat_payment',$3,'NGN','successful',$4,'subscription',$5,'Subscription seat payment')
     ON CONFLICT(reference) DO NOTHING`,
    [wallet.id, userId, price.plan_price, ref, subscriptionId]);
  await client.query('UPDATE wallets SET available_balance=available_balance-$2, updated_at=now() WHERE id=$1', [wallet.id, price.plan_price]);
  const { rows: [payment] } = await client.query(
    `INSERT INTO payments(user_id,subscription_id,reservation_id,purpose,flutterwave_reference,payment_method,amount,currency,platform_fee,owner_earning,status,verified_at)
     VALUES ($1,$2,$3,'new',$4,'wallet',$5,$6,$7,$8,'successful',now()) RETURNING *`,
    [userId, subscriptionId, reservation.id, ref, price.plan_price, price.currency, fee, net]);
  await membership.activateFromPayment(client, payment, reservation.id);
  await notify(client, sub.owner_id, 'wallet_earning', 'Payment received. Your earning is pending settlement.', { paymentId: payment.id });
  return { paymentId: payment.id, status: 'successful', reference: ref, membership: true };
}

async function payWithWallet(userId, subscriptionId, joinRequestId, idempotencyKey) {
  return db.withTransaction((c) => debitJoinerWallet(c, { userId, subscriptionId, joinRequestId, idempotencyKey }));
}

async function startDynamicBankTransfer(userId, subscriptionId, joinRequestId) {
  const ctx = await db.withTransaction(async (c) => {
    const { rows: [sub] } = await c.query(
      `SELECT s.*, sv.eligibility_status FROM subscriptions s JOIN services sv ON sv.id=s.service_id WHERE s.id=$1 FOR UPDATE OF s`,
      [subscriptionId]);
    if (!sub) throw new AppError(404, 'Listing not found');
    if (sub.status !== 'active' || sub.eligibility_status !== 'approved') throw new AppError(409, 'Listing is not available');
    if (sub.owner_id === userId) throw new AppError(403, 'You cannot join your own listing');
    let reservation;
    if (sub.approval_mode === 'manual') {
      if (!joinRequestId) throw new AppError(400, 'This listing requires an approved join request');
      const { rows: [jr] } = await c.query(
        `SELECT jr.status,r.status r_status,r.expires_at,r.id reservation_id FROM join_requests jr JOIN seat_reservations r ON r.id=jr.reservation_id
         WHERE jr.id=$1 AND jr.user_id=$2 AND jr.subscription_id=$3 FOR UPDATE OF jr`,
        [joinRequestId, userId, subscriptionId]);
      if (!jr || jr.status !== 'approved' || jr.r_status !== 'active' || new Date(jr.expires_at) < new Date()) throw new AppError(409, 'Your approval has expired or is not valid');
      reservation = { id: jr.reservation_id };
    } else {
      reservation = await seats.reserveSeat(c, { subscriptionId, userId, type: 'checkout', ttlMs: C.CHECKOUT_HOLD_MS });
    }
    const price = await pricing.getListingPrice(c, subscriptionId);
    const { fee, net } = pricing.breakdown(price.plan_price);
    const { rows: [user] } = await c.query('SELECT email,full_name,phone FROM users WHERE id=$1', [userId]);
    return { reservation, price, fee, net, user };
  });

  const txRef = `BT-${crypto.randomUUID()}`;
  let auth;
  try {
    auth = await flw.createDynamicBankTransfer({
      txRef,
      amount: toNaira(ctx.price.plan_price),
      currency: ctx.price.currency,
      email: ctx.user.email,
      fullName: ctx.user.full_name,
      phone: ctx.user.phone,
    });
  } catch (e) {
    await seats.setReservationStatus(ctx.reservation.id, 'cancelled');
    throw e;
  }

  try {
    const expiry = new Date(auth.account_expiration);
    const payment = await db.withTransaction(async (c) => {
      const { rows: [payment] } = await c.query(
        `INSERT INTO payments(user_id,subscription_id,reservation_id,purpose,flutterwave_reference,payment_method,virtual_account_number,virtual_account_bank,virtual_account_expiry,amount,currency,platform_fee,owner_earning,status)
         VALUES ($1,$2,$3,'new',$4,'bank_transfer',$5,$6,$7,$8,$9,$10,$11,'pending') RETURNING *`,
        [userId, subscriptionId, ctx.reservation.id, txRef, auth.transfer_account, auth.transfer_bank, expiry, ctx.price.plan_price, ctx.price.currency, ctx.fee, ctx.net]);
      await c.query(
        `INSERT INTO flutterwave_virtual_accounts(user_id,wallet_id,account_type,provider_account_id,account_number,bank_name,tx_ref,currency,status,expires_at,provider_payload)
         VALUES ($1,NULL,'dynamic',$2,$3,$4,$5,'NGN','active',$6,$7)`,
        [userId, txRef, auth.transfer_account, auth.transfer_bank, txRef, expiry, auth]);
      return payment;
    });
    return { paymentId: payment.id, reference: txRef, amount: ctx.price.plan_price, currency: ctx.price.currency, bankName: auth.transfer_bank, accountNumber: auth.transfer_account, accountName: auth.transfer_note || 'Flutterwave', expiresAt: expiry };
  } catch (e) {
    await seats.setReservationStatus(ctx.reservation.id, 'cancelled');
    throw e;
  }
}

async function processWalletFundingWebhook(data) {
  const txRef = data.tx_ref;
  if (!txRef) return;
  await db.withTransaction(async (c) => {
    const { rows: [account] } = await c.query(
      `SELECT * FROM flutterwave_virtual_accounts WHERE tx_ref=$1 AND account_type='static' FOR UPDATE`,
      [txRef]);
    if (!account) return;
    const verified = await flw.verifyByReference(txRef);
    if (!verified || verified.status !== 'successful' || verified.currency !== 'NGN') return;
    const amount = toKobo(verified.amount);
    const ref = `FUND-${verified.id || verified.flw_ref || crypto.randomUUID()}`;
    const inserted = await c.query(
      `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,flutterwave_reference,description)
       VALUES ((SELECT id FROM wallets WHERE user_id=$1),$1,'funding',$2,'NGN','successful',$3,$4,'Wallet funding')
       ON CONFLICT(reference) DO NOTHING RETURNING id`,
      [account.user_id, amount, ref, String(verified.flw_ref || verified.id)]);
    if (!inserted.rowCount) return;
    await c.query('UPDATE wallets SET available_balance=available_balance+$2, updated_at=now() WHERE user_id=$1', [account.user_id, amount]);
    await ledger.record(c, { type: 'wallet_funding', refType: 'wallet', refId: account.wallet_id, from: C.ACCOUNTS.PROVIDER_CLEARING, to: C.ACCOUNTS.HELD, amount, currency: 'NGN' });
  });
}

async function addWithdrawalAccount(userId, body) {
  const resolved = await flw.resolveBankAccount({ accountNumber: body.accountNumber, bankCode: body.bankCode });
  const accountName = resolved.account_name || resolved.accountName;
  if (!accountName) throw new AppError(422, 'Bank account could not be verified');
  const { rows: [account] } = await db.query(
    `INSERT INTO withdrawal_accounts(user_id,bank_name,bank_code,account_number,account_name,verified)
     VALUES ($1,$2,$3,$4,$5,true)
     ON CONFLICT(user_id,account_number,bank_code) DO UPDATE SET account_name=EXCLUDED.account_name,verified=true,updated_at=now()
     RETURNING *`,
    [userId, body.bankName, body.bankCode, body.accountNumber, accountName]);
  return account;
}

async function withdraw(userId, accountId, amount, idempotencyKey) {
  return db.withTransaction(async (c) => {
    await ensureWallet(c, userId);
    const { rows: [wallet] } = await c.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
    const { rows: [account] } = await c.query('SELECT * FROM withdrawal_accounts WHERE id=$1 AND user_id=$2', [accountId, userId]);
    if (!account || !account.verified) throw new AppError(404, 'Verified withdrawal account not found');
    if (!Number.isInteger(amount) || amount <= 0) throw new AppError(422, 'Invalid withdrawal amount');
    if (wallet.available_balance < amount) throw new AppError(422, 'Insufficient wallet balance', 'INSUFFICIENT_FUNDS');
    const reference = `WD-${crypto.randomUUID()}`;
    const { rows: [withdrawal] } = await c.query(
      `INSERT INTO wallet_withdrawals(user_id,wallet_id,withdrawal_account_id,amount,currency,status,reference,idempotency_key)
       VALUES ($1,$2,$3,$4,'NGN','pending',$5,$6) RETURNING *`,
      [userId, wallet.id, account.id, amount, reference, idempotencyKey]);
    await c.query('UPDATE wallets SET available_balance=available_balance-$2,reserved_balance=reserved_balance+$2,updated_at=now() WHERE id=$1', [wallet.id, amount]);
    await c.query(
      `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
       VALUES ($1,$2,'withdrawal',$3,'NGN','pending',$4,'withdrawal',$5,'Withdrawal requested')`,
      [wallet.id, userId, amount, reference, withdrawal.id]);
    try {
      const transfer = await flw.createTransfer({
        reference,
        amount: toNaira(amount),
        currency: 'NGN',
        accountBank: account.bank_code,
        accountNumber: account.account_number,
        beneficiaryName: account.account_name,
        narration: 'Splitrush wallet withdrawal',
      });
      await c.query(`UPDATE wallet_withdrawals SET status='processing',flutterwave_transfer_id=$2,processed_at=now() WHERE id=$1`, [withdrawal.id, String(transfer.id)]);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
         VALUES ($1,$2,'withdrawal',$3,'NGN','successful',$4,'withdrawal',$5,'Withdrawal processing initiated')
         ON CONFLICT(reference) DO NOTHING`,
        [wallet.id, userId, amount, `${reference}:initiated`, withdrawal.id]);
      await audit(c, { userId, action: 'wallet.withdrawal.request', entityType: 'wallet_withdrawal', entityId: withdrawal.id, details: { amount, accountId: account.id } });
      return { ...withdrawal, status: 'processing' };
    } catch (e) {
      await c.query(`UPDATE wallet_withdrawals SET status='failed',failure_reason=$2 WHERE id=$1`, [withdrawal.id, e.message]);
      await c.query('UPDATE wallets SET available_balance=available_balance+$2,reserved_balance=reserved_balance-$2,updated_at=now() WHERE id=$1', [wallet.id, amount]);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
         VALUES ($1,$2,'withdrawal_reversal',$3,'NGN','reversed',$4,'withdrawal',$5,'Withdrawal failed; funds returned')
         ON CONFLICT(reference) DO NOTHING`,
        [wallet.id, userId, amount, `${reference}:reversal`, withdrawal.id]);
      throw new AppError(502, `Withdrawal failed: ${e.message}`);
    }
  });
}

async function handleWithdrawalWebhook(data) {
  if (!data.reference) return;
  await db.withTransaction(async (c) => {
    const { rows: [withdrawal] } = await c.query(
      `SELECT * FROM wallet_withdrawals WHERE reference=$1 FOR UPDATE`,
      [data.reference]);
    if (!withdrawal) return;
    const successful = /^successful$/i.test(data.status || '');
    const failed = /^(failed|reversed)$/i.test(data.status || '');
    if (successful) {
      if (withdrawal.status === 'successful') return;
      await c.query(
        `UPDATE wallets SET reserved_balance=GREATEST(reserved_balance-$2,0),updated_at=now() WHERE id=$1`,
        [withdrawal.wallet_id, withdrawal.amount]);
      await c.query(
        `UPDATE wallet_withdrawals SET status='successful',flutterwave_transfer_id=$2,processed_at=now() WHERE id=$1`,
        [withdrawal.id, data.id ? String(data.id) : withdrawal.flutterwave_transfer_id]);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
         VALUES ($1,$2,'withdrawal',$3,'NGN','successful',$4,'withdrawal',$5,'Withdrawal completed')
         ON CONFLICT(reference) DO NOTHING`,
        [withdrawal.wallet_id, withdrawal.user_id, withdrawal.amount, `${withdrawal.reference}:completed`, withdrawal.id]);
      await audit(c, { userId: withdrawal.user_id, action: 'wallet.withdrawal.success', entityType: 'wallet_withdrawal', entityId: withdrawal.id, details: { amount: withdrawal.amount } });
      return;
    }
    if (failed) {
      if (withdrawal.status === 'failed' || withdrawal.status === 'reversed') return;
      await c.query(
        `UPDATE wallets SET available_balance=available_balance+$2,reserved_balance=GREATEST(reserved_balance-$2,0),updated_at=now() WHERE id=$1`,
        [withdrawal.wallet_id, withdrawal.amount]);
      await c.query(
        `UPDATE wallet_withdrawals SET status=$2,failure_reason=$3,processed_at=now() WHERE id=$1`,
        [withdrawal.id, /^reversed$/i.test(data.status || '') ? 'reversed' : 'failed', data.complete_message || 'Transfer failed']);
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
         VALUES ($1,$2,'withdrawal_reversal',$3,'NGN','reversed',$4,'withdrawal',$5,'Withdrawal reversed; funds returned')
         ON CONFLICT(reference) DO NOTHING`,
        [withdrawal.wallet_id, withdrawal.user_id, withdrawal.amount, `${withdrawal.reference}:reversal`, withdrawal.id]);
      await ledger.record(c, { type: 'withdrawal_reversal', refType: 'wallet_withdrawal', refId: withdrawal.id, from: C.ACCOUNTS.PAYOUTS_CLEARING, to: C.ACCOUNTS.HELD, amount: withdrawal.amount, currency: withdrawal.currency });
      await audit(c, { userId: withdrawal.user_id, action: 'wallet.withdrawal.reversal', entityType: 'wallet_withdrawal', entityId: withdrawal.id, details: { amount: withdrawal.amount } });
    }
  });
}

module.exports = { ensureWallet, getWallet, provisionStaticVirtualAccount, payWithWallet, startDynamicBankTransfer, processWalletFundingWebhook, addWithdrawalAccount, withdraw, handleWithdrawalWebhook };

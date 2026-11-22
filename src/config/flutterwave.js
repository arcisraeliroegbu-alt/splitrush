// Thin Flutterwave v3 REST client. The secret key only ever comes from the environment.
const crypto = require('crypto');
const { AppError } = require('../utils/errors');
const BASE = 'https://api.flutterwave.com/v3';

const headers = () => ({ Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json' });

async function call(path, options = {}) {
  const res = await fetch(BASE + path, { ...options, headers: headers() });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

// Creates a hosted checkout and returns its URL. Amount is passed in NAIRA (Flutterwave unit).
async function initializePayment({ tx_ref, amount, currency, redirect_url, customer, meta }) {
  const { res, body } = await call('/payments', {
    method: 'POST',
    body: JSON.stringify({ tx_ref, amount, currency, redirect_url, customer, meta, customizations: { title: 'Subscription membership' } }),
  });
  if (!res.ok || body.status !== 'success') throw new AppError(502, body.message || 'Could not start payment', 'PAYMENT_INIT_FAILED');
  return body.data.link;
}

// Server-side verification: the ONLY source of truth for payment success.
// Returns the transaction object, null if Flutterwave has no record, and THROWS when the
// answer is uncertain (network/API error) so callers never treat uncertainty as failure.
async function verifyByReference(txRef) {
  const { res, body } = await call(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`);
  if (res.status === 404 || (body.status === 'error' && /no transaction/i.test(body.message || ''))) return null;
  if (!res.ok || body.status !== 'success') throw new Error(body.message || 'verification failed');
  return body.data;
}

async function refund(transactionId, amountNaira) {
  const { res, body } = await call(`/transactions/${transactionId}/refund`, { method: 'POST', body: JSON.stringify({ amount: amountNaira }) });
  if (!res.ok || body.status !== 'success') throw new Error(body.message || 'refund failed');
  return body;
}

// NOTE: confirm the exact refund-status endpoint in your Flutterwave dashboard docs before launch.
async function getRefund(refundId) {
  const { res, body } = await call(`/refunds/${refundId}`);
  if (!res.ok || body.status !== 'success') throw new Error(body.message || 'refund lookup failed');
  return body.data;
}

// Payout transfer to a saved beneficiary. Only used when PAYOUTS_ENABLED=true (custody confirmed).
async function createTransfer({ reference, amount, currency, beneficiary, accountBank, accountNumber, beneficiaryName, narration }) {
  const payload = beneficiary
    ? { reference, amount, currency, beneficiary, narration }
    : { reference, amount, currency, account_bank: accountBank, account_number: accountNumber, beneficiary_name: beneficiaryName, narration };
  const { res, body } = await call('/transfers', { method: 'POST', body: JSON.stringify(payload) });
  if (!res.ok || body.status !== 'success') throw new Error(body.message || 'transfer failed');
  return body.data;
}

async function createStaticVirtualAccount({ email, phone, fullName, txRef, bvn, nin }) {
  const [firstname, ...rest] = String(fullName).trim().split(/\s+/);
  const identity = bvn ? { bvn } : nin ? { nin } : {};
  const payload = {
    email,
    tx_ref: txRef,
    phonenumber: phone || undefined,
    is_permanent: true,
    firstname,
    lastname: rest.join(' ') || firstname,
    narration: 'Splitrush wallet funding',
    ...identity,
  };
  const { res, body } = await call('/virtual-account-numbers', { method: 'POST', body: JSON.stringify(payload) });
  if (!res.ok || body.status !== 'success') throw new AppError(502, body.message || 'Could not create virtual account', 'VIRTUAL_ACCOUNT_FAILED');
  return body.data;
}

async function createDynamicBankTransfer({ txRef, amount, currency, email, fullName, phone, expiresSeconds = 3600 }) {
  const payload = {
    tx_ref: txRef,
    amount,
    currency,
    email,
    fullname: fullName,
    phone_number: phone || undefined,
    bank_transfer_options: { expires: expiresSeconds },
  };
  const { res, body } = await call('/charges?type=bank_transfer', { method: 'POST', body: JSON.stringify(payload) });
  if (!res.ok || body.status !== 'success') throw new AppError(502, body.message || 'Could not start bank transfer', 'BANK_TRANSFER_FAILED');
  const authorization = body.data && body.data.meta && body.data.meta.authorization;
  if (!authorization) throw new AppError(502, 'Flutterwave did not return transfer account details', 'BANK_TRANSFER_FAILED');
  return authorization;
}

async function resolveBankAccount({ accountNumber, bankCode }) {
  const { res, body } = await call('/accounts/resolve', {
    method: 'POST',
    body: JSON.stringify({ account_number: accountNumber, account_bank: bankCode }),
  });
  if (!res.ok || body.status !== 'success') throw new AppError(502, body.message || 'Could not verify bank account', 'BANK_RESOLUTION_FAILED');
  return body.data;
}

// Flutterwave sends your dashboard "secret hash" in the `verif-hash` header. Constant-time compare.
function verifySignature(headerValue) {
  const expected = Buffer.from(process.env.FLW_SECRET_HASH || '');
  const got = Buffer.from(headerValue || '');
  return expected.length > 0 && expected.length === got.length && crypto.timingSafeEqual(expected, got);
}
module.exports = { initializePayment, verifyByReference, refund, getRefund, createTransfer, createStaticVirtualAccount, createDynamicBankTransfer, resolveBankAccount, verifySignature };

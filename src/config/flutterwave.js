// Thin Flutterwave v3 REST client. The secret key only ever comes from the environment.
const crypto = require('crypto');
const { AppError } = require('../utils/errors');
const BASE = 'https://api.flutterwave.com/v3';

const headers = () => ({ Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json' });

async function call(path, options = {}) {
  if (!process.env.FLW_SECRET_KEY) {
    throw new AppError(503, 'Flutterwave payments are not configured', 'FLUTTERWAVE_NOT_CONFIGURED');
  }
  let res;
  try {
    res = await fetch(BASE + path, {
      ...options,
      signal: options.signal || AbortSignal.timeout(15000),
      headers: { ...headers(), ...(options.headers || {}) },
    });
  } catch (error) {
    throw new AppError(502, 'Flutterwave is temporarily unavailable. Please try again.', 'FLUTTERWAVE_UNAVAILABLE');
  }
  let body;
  try {
    body = await res.json();
  } catch {
    body = {};
  }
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

async function verifyByTransactionId(transactionId) {
  const id = String(transactionId);
  if (!/^[1-9]\d*$/.test(id)) {
    throw new AppError(422, 'Flutterwave returned an invalid transaction ID', 'INVALID_TRANSACTION_ID');
  }
  const { res, body } = await call(`/transactions/${encodeURIComponent(id)}/verify`);
  if (res.status === 404) return null;
  if (!res.ok || body.status !== 'success') throw new Error(body.message || 'verification failed');
  return body.data;
}

// Refunds are credited to the SplitRush wallet (agreed rule), so no provider refund call exists here.

// Bank transfer for an admin-approved withdrawal. Only used when PAYOUTS_ENABLED=true (custody confirmed).
// A 4xx answer is an explicit refusal (nothing was created): TRANSFER_REJECTED. Any other failure leaves
// the outcome unknown (TRANSFER_UNCERTAIN) and must never be retried blindly.
async function createTransfer({ reference, amount, currency, beneficiary, accountBank, accountNumber, beneficiaryName, narration }) {
  const payload = beneficiary
    ? { reference, amount, currency, beneficiary, narration }
    : { reference, amount, currency, account_bank: accountBank, account_number: accountNumber, beneficiary_name: beneficiaryName, narration };
  let res;
  let body;
  try {
    ({ res, body } = await call('/transfers', { method: 'POST', body: JSON.stringify(payload) }));
  } catch (e) {
    throw new AppError(502, e.message, 'TRANSFER_UNCERTAIN');
  }
  if (res.ok && body.status === 'success' && body.data) return body.data;
  const rejected = res.status >= 400 && res.status < 500;
  throw new AppError(502, body.message || 'Flutterwave could not create the transfer', rejected ? 'TRANSFER_REJECTED' : 'TRANSFER_UNCERTAIN');
}

// Nigerian banks for withdrawal accounts (GET /v3/banks/:country, "Get all banks").
async function getBanks(country = 'NG') {
  const { res, body } = await call(`/banks/${encodeURIComponent(country)}`);
  if (!res.ok || body.status !== 'success' || !Array.isArray(body.data)) {
    throw new AppError(502, body.message || 'Could not load the bank list', 'BANK_LIST_FAILED');
  }
  return body.data;
}

// Optional request-side expiry. The NGN virtual-account guide does not document an expiry request
// field, so nothing is sent unless FLW_DYNAMIC_VA_EXPIRES_SECONDS is set after confirming the field
// in your Flutterwave sandbox. The expiry Flutterwave RETURNS is always the one we enforce.
function configuredDynamicExpirySeconds() {
  const value = Number.parseInt(process.env.FLW_DYNAMIC_VA_EXPIRES_SECONDS || '', 10);
  return Number.isInteger(value) && value > 0 ? value : null;
}

// Dynamic NGN virtual account (POST /v3/virtual-account-numbers). No BVN/NIN is sent: the guide only
// requires those for static accounts. Amount is in NAIRA.
async function createDynamicVirtualAccount({ txRef, amount, currency, email, firstName, lastName, phone }) {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new AppError(422, 'The amount must be a whole number of Naira for bank transfer');
  }
  const expiresSeconds = configuredDynamicExpirySeconds();
  const payload = {
    tx_ref: txRef,
    amount,
    currency,
    email,
    firstname: firstName || 'SplitRush',
    lastname: lastName || 'Customer',
    phonenumber: phone || undefined,
    narration: 'SplitRush bank transfer',
    ...(expiresSeconds ? { expires: String(expiresSeconds) } : {}),
  };
  const { res, body } = await call('/virtual-account-numbers', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const data = body.data;
  if (!res.ok || body.status !== 'success' || !data || !data.account_number || !data.bank_name) {
    throw new AppError(502, body.message || 'Flutterwave could not create a bank transfer account', 'BANK_TRANSFER_FAILED');
  }
  return data;
}

// Parses Flutterwave timestamps. Seen in practice: "2026-06-10 17:48:49" (docs example) and
// "2026-11-28 1:20:20 AM" (live API response). Zone-less values are read as UTC only so that two
// values from the same response can be subtracted; the absolute zone is never assumed.
const LOCAL_TIMESTAMP = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(AM|PM)?$/i;
function parseProviderTimestamp(value) {
  if (typeof value !== 'string' || !value.trim() || value === 'N/A') return null;
  const trimmed = value.trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const date = new Date(trimmed.replace(' ', 'T'));
    return Number.isFinite(date.getTime()) ? { date, hasZone: true } : null;
  }
  const m = trimmed.match(LOCAL_TIMESTAMP);
  if (!m) return null;
  let hour = Number(m[4]);
  const meridiem = m[7] && m[7].toUpperCase();
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'PM' && hour !== 12) hour += 12;
    if (meridiem === 'AM' && hour === 12) hour = 0;
  } else if (hour > 23) {
    return null;
  }
  const [year, month, day, minute, second] = [m[1], m[2], m[3], m[5], m[6] || 0].map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // Reject impossible dates such as 2026-02-31 instead of letting them roll over.
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || minute > 59 || second > 59) return null;
  return { date, hasZone: false };
}

// Authoritative expiry for a dynamic account, taken from Flutterwave's own response.
// Preferred: the lifetime Flutterwave reports (expiry_date - created_at, same clock) applied to the
// moment we received the account, which never extends the provider's window. Never invents a value.
function dynamicAccountExpiry(providerAccount, receivedAt = new Date()) {
  const expiry = parseProviderTimestamp(providerAccount && providerAccount.expiry_date);
  if (!expiry) {
    throw new AppError(502, 'Flutterwave did not return an expiry for the transfer account', 'BANK_TRANSFER_FAILED');
  }
  const created = parseProviderTimestamp(providerAccount.created_at);
  if (created && created.hasZone === expiry.hasZone) {
    const lifetimeMs = expiry.date - created.date;
    if (lifetimeMs <= 0 || lifetimeMs > 366 * 24 * 60 * 60 * 1000) {
      throw new AppError(502, 'Flutterwave returned an invalid transfer-account lifetime', 'BANK_TRANSFER_FAILED');
    }
    return new Date(receivedAt.getTime() + lifetimeMs);
  }
  if (expiry.hasZone) return expiry.date;
  throw new AppError(502, 'Flutterwave returned an expiry that cannot be interpreted safely', 'BANK_TRANSFER_FAILED');
}

// Payout Subaccount creation. Body fields are the ones in Flutterwave's payout-subaccount guide.
async function createPayoutSubaccount({ accountName, email }) {
  const { res, body } = await call('/payout-subaccounts', {
    method: 'POST',
    body: JSON.stringify({
      account_name: accountName,
      email,
      country: 'NG',
    }),
  });
  if (!res.ok || body.status !== 'success' || !body.data) {
    throw new AppError(502, body.message || 'Flutterwave could not provision a wallet', 'PAYOUT_SUBACCOUNT_FAILED');
  }
  return body.data;
}

async function getPayoutSubaccountVirtualAccount(accountReference) {
  const { res, body } = await call(
    `/payout-subaccounts/${encodeURIComponent(accountReference)}/static-account?currency=NGN`,
  );
  const data = body.data;
  if (!res.ok || body.status !== 'success' || !data || !data.static_account || !data.bank_name) {
    throw new AppError(502, body.message || 'Flutterwave did not return a dedicated account', 'PAYOUT_ACCOUNT_FAILED');
  }
  return data;
}

async function getPayoutSubaccountBalance(accountReference) {
  const { res, body } = await call(
    `/payout-subaccounts/${encodeURIComponent(accountReference)}/balances?currency=NGN`,
  );
  if (!res.ok || body.status !== 'success') {
    throw new AppError(502, body.message || 'Could not retrieve the provider wallet balance', 'PAYOUT_BALANCE_FAILED');
  }
  return body.data;
}

async function getPayoutSubaccountTransactions(accountReference, from, to, page = 1, fetchLimit = 25) {
  const params = new URLSearchParams({ from, to, currency: 'NGN', page: String(page), fetch_limit: String(fetchLimit) });
  const { res, body } = await call(
    `/payout-subaccounts/${encodeURIComponent(accountReference)}/transactions?${params}`,
  );
  if (!res.ok || body.status !== 'success') {
    throw new AppError(502, body.message || 'Could not retrieve provider wallet history', 'PAYOUT_HISTORY_FAILED');
  }
  return body.data;
}

async function resolveBankAccount({ accountNumber, bankCode }) {
  const { res, body } = await call('/accounts/resolve', {
    method: 'POST',
    body: JSON.stringify({ account_number: accountNumber, account_bank: bankCode }),
  });
  if (!res.ok || body.status !== 'success') throw new AppError(502, body.message || 'Could not verify bank account', 'BANK_RESOLUTION_FAILED');
  return body.data;
}

async function createSubaccountTransfer({ reference, amount, accountReference, merchantId }) {
  const { res, body } = await call('/transfers', {
    method: 'POST',
    body: JSON.stringify({
      account_bank: 'flutterwave',
      account_number: merchantId,
      amount,
      currency: 'NGN',
      debit_currency: 'NGN',
      debit_subaccount: accountReference,
      reference,
      narration: 'SplitRush subscription checkout',
    }),
  });
  if (res.ok && body.status === 'success' && body.data) return body.data;
  // A 4xx is an explicit refusal (nothing was created). Anything else leaves the outcome unknown.
  const rejected = res.status >= 400 && res.status < 500;
  throw new AppError(502, body.message || 'Flutterwave could not initiate the wallet transfer',
    rejected ? 'PAYOUT_TRANSFER_REJECTED' : 'PAYOUT_TRANSFER_UNCERTAIN');
}

async function getTransfer(transferId) {
  const { res, body } = await call(`/transfers/${encodeURIComponent(String(transferId))}`);
  if (!res.ok || body.status !== 'success' || !body.data) {
    throw new AppError(502, body.message || 'Could not verify the wallet transfer', 'PAYOUT_TRANSFER_VERIFY_FAILED');
  }
  return body.data;
}

// Flutterwave sends the dashboard secret hash in `verif-hash`.
function verifySignature(headerValue) {
  const expected = Buffer.from(process.env.FLW_SECRET_HASH || '');
  const got = Buffer.from(headerValue || '');
  return expected.length > 0 && expected.length === got.length && crypto.timingSafeEqual(expected, got);
}
module.exports = {
  initializePayment,
  verifyByReference,
  verifyByTransactionId,
  createTransfer,
  getBanks,
  createDynamicVirtualAccount,
  createPayoutSubaccount,
  getPayoutSubaccountVirtualAccount,
  getPayoutSubaccountBalance,
  getPayoutSubaccountTransactions,
  createSubaccountTransfer,
  getTransfer,
  resolveBankAccount,
  verifySignature,
  dynamicAccountExpiry,
  parseProviderTimestamp,
};

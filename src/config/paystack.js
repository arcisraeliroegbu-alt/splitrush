// Thin Paystack REST client. The secret key only ever comes from the environment (never the browser).
// Amounts are in kobo on both sides, so nothing is converted here.
//
// Endpoints used (Paystack docs, read through a summary on 2026-12-04; confirm field names in test mode):
//   POST /dedicated_account/assign       create a customer + dedicated account; the result arrives by webhook
//   GET  /customer/:email_or_code        the customer, including its dedicated_account (missed-webhook check)
//   GET  /transaction/verify/:reference  the authoritative state of a payment
//   GET  /dedicated_account/requery      asks Paystack to re-check an account for missed transfers
//   GET  /transaction?customer=&status=success&from=   a customer's payments (missed-webhook fallback;
//        checked against the live test API on 2026-12-04, as were the verify fields used for deposits)
// Transfers (withdrawals) are listed further down. Webhooks: see verifyWebhook (W10).
const crypto = require('crypto');
const { AppError } = require('../utils/errors');

const BASE = 'https://api.paystack.co';

const secretKey = () => process.env.PAYSTACK_SECRET_KEY || '';
const configured = () => Boolean(secretKey());

async function call(path, options = {}) {
  if (!configured()) throw new AppError(503, 'Paystack payments are not configured', 'PAYSTACK_NOT_CONFIGURED');
  let res;
  try {
    res = await fetch(BASE + path, {
      ...options,
      signal: options.signal || AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${secretKey()}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
  } catch {
    throw new AppError(502, 'Paystack is temporarily unavailable. Please try again.', 'PAYSTACK_UNAVAILABLE');
  }
  let body;
  try { body = await res.json(); } catch { body = {}; }
  return { res, body };
}

const succeeded = ({ res, body }) => res.ok && body && body.status === true;
// A 4xx is Paystack refusing the request; anything else (5xx, timeout, odd body) is "uncertain".
const refused = ({ res }) => res.status >= 400 && res.status < 500;

// Constant-time check of the webhook signature against the exact bytes Paystack sent.
function verifySignature(rawBody, header) {
  if (!configured() || !Buffer.isBuffer(rawBody) || typeof header !== 'string' || !header) return false;
  const expected = Buffer.from(crypto.createHmac('sha512', secretKey()).update(rawBody).digest('hex'));
  const got = Buffer.from(header.trim().toLowerCase());
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

// Asks Paystack to create (and, for categories that need it, validate) a customer and assign a
// dedicated account. Our category needs no BVN, so only the customer's details and bank are sent.
async function assignDedicatedAccount({ email, firstName, lastName, phone, preferredBank }) {
  const result = await call('/dedicated_account/assign', {
    method: 'POST',
    body: JSON.stringify({
      email,
      first_name: firstName,
      last_name: lastName,
      phone,
      preferred_bank: preferredBank,
      country: 'NG',
    }),
  });
  if (succeeded(result)) return result.body;
  const message = (result.body && result.body.message) || 'Paystack could not create the account';
  throw new AppError(502, message, refused(result) ? 'PAYSTACK_ASSIGN_REJECTED' : 'PAYSTACK_ASSIGN_UNCERTAIN');
}

// The customer record, or null when Paystack has no such customer. Errors are "uncertain".
async function fetchCustomer(emailOrCode) {
  const result = await call(`/customer/${encodeURIComponent(emailOrCode)}`);
  if (succeeded(result)) return result.body.data || null;
  if (result.res.status === 404) return null;
  throw new AppError(502, 'Could not check the Paystack customer', 'PAYSTACK_UNCERTAIN');
}

// The verified transaction, or null when Paystack does not know the reference. Errors are "uncertain".
async function verifyTransaction(reference) {
  const result = await call(`/transaction/verify/${encodeURIComponent(reference)}`);
  if (succeeded(result)) return result.body.data || null;
  if (result.res.status === 404) return null;
  throw new AppError(502, 'Could not verify the payment with Paystack', 'PAYSTACK_UNCERTAIN');
}

// Successful transactions of one customer (Paystack's numeric customer id) since `from` (ISO time).
// Used to find dedicated-account deposits whose webhook never reached us; each one is still verified
// with verifyTransaction before anything is credited. Errors are "uncertain".
async function listCustomerTransactions({ customerId, from }) {
  const params = new URLSearchParams({ customer: String(customerId), status: 'success', perPage: '50', from });
  const result = await call(`/transaction?${params}`);
  if (!succeeded(result) || !Array.isArray(result.body.data)) throw new AppError(502, 'Could not list Paystack transactions', 'PAYSTACK_UNCERTAIN');
  return result.body.data;
}

async function requeryDedicatedAccount({ accountNumber, providerSlug, date }) {
  const params = new URLSearchParams({ account_number: accountNumber, provider_slug: providerSlug, date });
  const result = await call(`/dedicated_account/requery?${params}`);
  if (!succeeded(result)) throw new AppError(502, 'Paystack could not requery the account', 'PAYSTACK_UNCERTAIN');
  return result.body;
}

// Reads the account details out of a dedicated_account object (webhook or customer record).
// Returns null unless the essentials are there and Paystack has not marked it inactive.
function readDedicatedAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const bank = raw.bank && typeof raw.bank === 'object' ? raw.bank : {};
  const accountNumber = raw.account_number ? String(raw.account_number) : '';
  const bankName = bank.name ? String(bank.name) : '';
  if (!/^\d{10}$/.test(accountNumber) || !bankName || raw.active === false) return null;
  return {
    accountNumber,
    accountName: raw.account_name ? String(raw.account_name) : null,
    bankName,
    bankSlug: bank.slug ? String(bank.slug) : null,
  };
}

// ---- Transfers (design/WITHDRAWALS.md, design/PAYSTACK_REFERENCE.md) ----------------------------------
//   GET  /bank?currency=NGN&perPage=&page=   bank list (bank `code` is used everywhere else)
//   GET  /bank/resolve?account_number=&bank_code=   the account name the bank holds
//   POST /transferrecipient                  type nuban -> recipient_code
//   POST /transfer                           source balance; amount in kobo; our reference (never changed)
//   GET  /transfer/verify/:reference         the authoritative state of a transfer
//   GET  /balance                            the Paystack balance (before retrying low-balance sends)
// 401/403 mean OUR configuration is wrong: always "uncertain", never "refused"/"not found".
const notFoundOrRefused = ({ res }) => [400, 404, 422].includes(res.status);

async function listBanks() {
  const banks = [];
  for (let page = 1; page <= 10; page += 1) {
    const result = await call(`/bank?${new URLSearchParams({ currency: 'NGN', perPage: '100', page: String(page) })}`);
    if (!succeeded(result) || !Array.isArray(result.body.data)) throw new AppError(502, 'Could not load the bank list', 'BANK_LIST_FAILED');
    banks.push(...result.body.data);
    if (result.body.data.length < 100) break;
  }
  return banks;
}

// The bank's account name, or an AppError. Paystack's message never reaches the browser.
async function resolveAccount({ accountNumber, bankCode }) {
  const result = await call(`/bank/resolve?${new URLSearchParams({ account_number: accountNumber, bank_code: bankCode })}`);
  if (succeeded(result) && result.body.data && result.body.data.account_name) return result.body.data;
  if (notFoundOrRefused(result)) throw new AppError(422, 'Bank account could not be resolved', 'BANK_RESOLUTION_FAILED');
  throw new AppError(502, 'Paystack is temporarily unavailable', 'PAYSTACK_UNCERTAIN');
}

async function createRecipient({ name, accountNumber, bankCode }) {
  const result = await call('/transferrecipient', {
    method: 'POST',
    body: JSON.stringify({ type: 'nuban', name, account_number: accountNumber, bank_code: bankCode, currency: 'NGN' }),
  });
  const data = succeeded(result) && result.body.data;
  if (data && data.recipient_code && data.active !== false) return { recipientCode: String(data.recipient_code) };
  if (notFoundOrRefused(result)) throw new AppError(422, 'Transfer recipient was refused', 'RECIPIENT_REFUSED');
  throw new AppError(502, 'Paystack is temporarily unavailable', 'PAYSTACK_UNCERTAIN');
}

// Never throws for the transfer outcome: { outcome: 'ok', data } | { outcome: 'refused', message } |
// { outcome: 'uncertain' } (timeout, 5xx, our own 401/403, odd body). The caller decides.
async function initiateTransfer({ amount, recipient, reference, reason }) {
  let result;
  try {
    result = await call('/transfer', {
      method: 'POST',
      body: JSON.stringify({ source: 'balance', amount, currency: 'NGN', recipient, reference, reason }),
    });
  } catch {
    return { outcome: 'uncertain' };
  }
  if (result.res.status === 200 && result.body && result.body.status === true && result.body.data && result.body.data.status) {
    return { outcome: 'ok', data: result.body.data };
  }
  if (notFoundOrRefused(result)) return { outcome: 'refused', message: String((result.body && result.body.message) || '') };
  return { outcome: 'uncertain' };
}

// { found: true, data } | { found: false } (Paystack has no transfer with this reference). Anything
// else throws PAYSTACK_UNCERTAIN so the caller retries later instead of guessing.
async function verifyTransfer(reference) {
  const result = await call(`/transfer/verify/${encodeURIComponent(reference)}`);
  if (result.res.status === 200 && succeeded(result) && result.body.data) return { found: true, data: result.body.data };
  if (notFoundOrRefused(result)) return { found: false };
  throw new AppError(502, 'Could not verify the transfer with Paystack', 'PAYSTACK_UNCERTAIN');
}

// NGN balance in kobo, or null if it can't be read.
async function fetchBalance() {
  try {
    const result = await call('/balance');
    if (!succeeded(result) || !Array.isArray(result.body.data)) return null;
    const ngn = result.body.data.find((b) => b.currency === 'NGN');
    return ngn && Number.isFinite(Number(ngn.balance)) ? Number(ngn.balance) : null;
  } catch { return null; }
}

// ---- Webhook signature (W10) -------------------------------------------------------------------------
// Current method: `Paystack-Signature: t=<unix>,v1=<whk_key_id>:<hex>` (one or two v1 entries during a
// secret rotation) = HMAC-SHA512(signing secret, `${t}.${rawBody}`), rejected if t is > 300s off.
// Fallback (deprecated x-paystack-signature, HMAC-SHA512 of the raw body with the secret key) is used
// ONLY when the new header is absent, and the caller logs it. Returns { ok, method, reason }.
const SIGNATURE_WINDOW_S = 300;
const hexEqual = (a, b) => {
  const x = Buffer.from(String(a).toLowerCase());
  const y = Buffer.from(String(b).toLowerCase());
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function verifyWebhook(rawBody, { signature, legacy }, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!Buffer.isBuffer(rawBody)) return { ok: false, reason: 'no raw body' };
  if (typeof signature === 'string' && signature.trim()) {
    const secret = process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET || '';
    if (!secret) return { ok: false, reason: 'signing secret not configured' };
    const parts = signature.split(',').map((p) => p.trim());
    const t = (parts.find((p) => p.startsWith('t=')) || '').slice(2);
    if (!/^\d+$/.test(t)) return { ok: false, reason: 'no timestamp' };
    if (Math.abs(nowSeconds - Number(t)) > SIGNATURE_WINDOW_S) return { ok: false, reason: 'stale timestamp' };
    const expected = crypto.createHmac('sha512', secret).update(Buffer.concat([Buffer.from(`${t}.`), rawBody])).digest('hex');
    const sigs = parts.filter((p) => p.startsWith('v1=')).map((p) => { const v = p.slice(3); const i = v.lastIndexOf(':'); return i >= 0 ? v.slice(i + 1) : v; });
    return sigs.some((s) => /^[0-9a-f]{128}$/i.test(s) && hexEqual(s, expected))
      ? { ok: true, method: 'signing_secret' } : { ok: false, reason: 'signature mismatch' };
  }
  if (typeof legacy === 'string' && legacy.trim()) {
    return verifySignature(rawBody, legacy) ? { ok: true, method: 'legacy' } : { ok: false, reason: 'legacy signature mismatch' };
  }
  return { ok: false, reason: 'no signature' };
}

module.exports = {
  configured,
  verifySignature,
  verifyWebhook,
  listBanks,
  resolveAccount,
  createRecipient,
  initiateTransfer,
  verifyTransfer,
  fetchBalance,
  assignDedicatedAccount,
  fetchCustomer,
  verifyTransaction,
  listCustomerTransactions,
  requeryDedicatedAccount,
  readDedicatedAccount,
};

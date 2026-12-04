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
// Webhooks are signed: x-paystack-signature = HMAC-SHA512 of the raw body with the secret key.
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

module.exports = {
  configured,
  verifySignature,
  assignDedicatedAccount,
  fetchCustomer,
  verifyTransaction,
  listCustomerTransactions,
  requeryDedicatedAccount,
  readDedicatedAccount,
};

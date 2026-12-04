// Unit tests for payment rules that do not need a database.
const test = require('node:test');
const assert = require('node:assert/strict');
const flutterwave = require('../src/config/flutterwave');
const pricing = require('../src/services/pricingService');
const wallet = require('../src/services/walletService');

function withFetch(handler, fn) {
  return async () => {
    const originalFetch = global.fetch;
    const originalSecret = process.env.FLW_SECRET_KEY;
    process.env.FLW_SECRET_KEY = 'test-secret';
    global.fetch = handler;
    try {
      await fn();
    } finally {
      global.fetch = originalFetch;
      if (originalSecret === undefined) delete process.env.FLW_SECRET_KEY;
      else process.env.FLW_SECRET_KEY = originalSecret;
    }
  };
}
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('platform fee is 10% of the seat price only: ₦5,000 seat -> ₦500 fee -> ₦5,500 total', () => {
  const checkout = pricing.joinCheckoutBreakdown({ plan_price: 500000, ownership_type: 'member' });
  assert.equal(checkout.seatPrice, 500000);
  assert.equal(checkout.displayPlatformFee, 50000);
  assert.equal(checkout.total, 550000);
  assert.equal(checkout.ownerEarning, 500000);
});

test('dynamic-account expiry uses the lifetime Flutterwave reports, applied to our clock', () => {
  const receivedAt = new Date('2026-01-01T10:00:00Z');
  // Example from the NGN virtual-account guide: created 17:48:49, expires 18:48:49 (one hour).
  const expiry = flutterwave.dynamicAccountExpiry({
    created_at: '2026-06-10 17:48:49',
    expiry_date: '2026-06-10 18:48:49',
  }, receivedAt);
  assert.equal(expiry.toISOString(), '2026-01-01T11:00:00.000Z');
});

test('dynamic-account expiry understands the 12-hour format the live API returns', () => {
  const receivedAt = new Date('2026-01-01T10:00:00Z');
  const lifetime = (created_at, expiry_date) =>
    flutterwave.dynamicAccountExpiry({ created_at, expiry_date }, receivedAt) - receivedAt;
  assert.equal(lifetime('2026-11-28 1:20:20 AM', '2026-11-28 2:20:20 AM'), 60 * 60 * 1000);
  assert.equal(lifetime('2026-11-28 11:30:00 AM', '2026-11-28 12:30:00 PM'), 60 * 60 * 1000);   // noon
  assert.equal(lifetime('2026-11-28 11:45:00 PM', '2026-11-29 12:15:00 AM'), 30 * 60 * 1000);   // midnight
  assert.equal(flutterwave.parseProviderTimestamp('2026-11-28 13:20:20 PM'), null);
  assert.equal(flutterwave.parseProviderTimestamp('2026-02-31 10:00:00'), null);
});

test('dynamic-account expiry is never invented when Flutterwave omits or garbles it', () => {
  assert.throws(() => flutterwave.dynamicAccountExpiry({ created_at: '2026-06-10 17:48:49' }), /did not return an expiry/);
  assert.throws(() => flutterwave.dynamicAccountExpiry({ expiry_date: 'N/A' }), /did not return an expiry/);
  assert.throws(() => flutterwave.dynamicAccountExpiry({ expiry_date: '2026-06-10 18:48:49' }), /cannot be interpreted/);
  assert.throws(() => flutterwave.dynamicAccountExpiry({
    created_at: '2026-06-10 18:48:49', expiry_date: '2026-06-10 17:48:49',
  }), /invalid transfer-account lifetime/);
});

test('dynamic-account request sends no BVN/NIN and no expiry unless configured', withFetch(async (url, options) => {
  const body = JSON.parse(options.body);
  assert.equal(url, 'https://api.flutterwave.com/v3/virtual-account-numbers');
  assert.equal(body.bvn, undefined);
  assert.equal(body.nin, undefined);
  assert.equal(body.is_permanent, undefined);
  assert.equal(body.expires, process.env.FLW_DYNAMIC_VA_EXPIRES_SECONDS ? String(process.env.FLW_DYNAMIC_VA_EXPIRES_SECONDS) : undefined);
  assert.equal(body.amount, 5500);
  return json(200, { status: 'success', data: { account_number: '0123456789', bank_name: 'Test MFB' } });
}, async () => {
  const previous = process.env.FLW_DYNAMIC_VA_EXPIRES_SECONDS;
  delete process.env.FLW_DYNAMIC_VA_EXPIRES_SECONDS;
  try {
    await flutterwave.createDynamicVirtualAccount({ txRef: 'BT-1', amount: 5500, currency: 'NGN', email: 'a@b.co' });
  } finally {
    if (previous !== undefined) process.env.FLW_DYNAMIC_VA_EXPIRES_SECONDS = previous;
  }
}));

test('payout subaccount creation sends only the documented fields', withFetch(async (url, options) => {
  assert.equal(url, 'https://api.flutterwave.com/v3/payout-subaccounts');
  assert.deepEqual(Object.keys(JSON.parse(options.body)).sort(), ['account_name', 'country', 'email']);
  return json(200, { status: 'success', data: { id: 1, account_reference: 'PSA1', barter_id: 'b1' } });
}, async () => {
  await flutterwave.createPayoutSubaccount({ accountName: 'Ada Obi', email: 'ada@example.com' });
}));

test('subaccount sweep debits the subaccount into the merchant ID', withFetch(async (url, options) => {
  const body = JSON.parse(options.body);
  assert.equal(url, 'https://api.flutterwave.com/v3/transfers');
  assert.equal(body.account_bank, 'flutterwave');
  assert.equal(body.account_number, 'MERCHANT-1');
  assert.equal(body.debit_subaccount, 'PSA-REF');
  assert.equal(body.currency, 'NGN');
  return json(200, { status: 'success', data: { id: 77, status: 'NEW' } });
}, async () => {
  const data = await flutterwave.createSubaccountTransfer({
    reference: 'PSWEEP-1', amount: 3000, accountReference: 'PSA-REF', merchantId: 'MERCHANT-1',
  });
  assert.equal(data.status, 'NEW');
}));

test('a refused sweep is distinguishable from an unknown outcome', async () => {
  await withFetch(async () => json(400, { status: 'error', message: 'Insufficient balance' }), async () => {
    await assert.rejects(flutterwave.createSubaccountTransfer({ reference: 'r', amount: 1, accountReference: 'a', merchantId: 'm' }),
      (error) => error.code === 'PAYOUT_TRANSFER_REJECTED');
  })();
  await withFetch(async () => json(503, {}), async () => {
    await assert.rejects(flutterwave.createSubaccountTransfer({ reference: 'r', amount: 1, accountReference: 'a', merchantId: 'm' }),
      (error) => error.code === 'PAYOUT_TRANSFER_UNCERTAIN');
  })();
});

test('webhook signature must match the configured secret hash exactly', () => {
  const previous = process.env.FLW_SECRET_HASH;
  process.env.FLW_SECRET_HASH = 'my-hash';
  try {
    assert.equal(flutterwave.verifySignature('my-hash'), true);
    assert.equal(flutterwave.verifySignature('my-hasH'), false);
    assert.equal(flutterwave.verifySignature(''), false);
    assert.equal(flutterwave.verifySignature(undefined), false);
    process.env.FLW_SECRET_HASH = '';
    assert.equal(flutterwave.verifySignature(''), false);           // an unset secret never matches
  } finally {
    if (previous === undefined) delete process.env.FLW_SECRET_HASH;
    else process.env.FLW_SECRET_HASH = previous;
  }
});

test('paid amount must equal the requested amount or Flutterwave’s quoted amount', () => {
  assert.equal(wallet.paidAmountMatches(500000, 500000, 500200), true);
  assert.equal(wallet.paidAmountMatches(500200, 500000, 500200), true);
  assert.equal(wallet.paidAmountMatches(499900, 500000, 500200), false);   // underpaid
  assert.equal(wallet.paidAmountMatches(600000, 500000, 500200), false);   // overpaid
  assert.equal(wallet.paidAmountMatches(0, 0, null), false);
  assert.equal(wallet.paidAmountMatches(Number.NaN, 500000, null), false);
});

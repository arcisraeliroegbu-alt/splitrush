const test = require('node:test');
const assert = require('node:assert/strict');
const flutterwave = require('../src/config/flutterwave');

test('transaction verification uses Flutterwave’s transaction-ID endpoint', async () => {
  const originalFetch = global.fetch;
  const originalSecret = process.env.FLW_SECRET_KEY;
  let requestUrl;
  let requestHeaders;
  global.fetch = async (url, options) => {
    requestUrl = url;
    requestHeaders = options.headers;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: 'success',
        data: { id: 12345, tx_ref: 'SUB-test', status: 'successful' },
      }),
    };
  };
  process.env.FLW_SECRET_KEY = 'test-secret';
  try {
    const result = await flutterwave.verifyByTransactionId(12345);
    assert.equal(requestUrl, 'https://api.flutterwave.com/v3/transactions/12345/verify');
    assert.equal(requestHeaders.Authorization, 'Bearer test-secret');
    assert.equal(result.tx_ref, 'SUB-test');
  } finally {
    global.fetch = originalFetch;
    if (originalSecret === undefined) delete process.env.FLW_SECRET_KEY;
    else process.env.FLW_SECRET_KEY = originalSecret;
  }
});

test('transaction verification rejects non-numeric IDs before making a request', async () => {
  const originalFetch = global.fetch;
  let requestAttempted = false;
  global.fetch = async () => {
    requestAttempted = true;
    throw new Error('Unexpected request');
  };
  try {
    await assert.rejects(
      flutterwave.verifyByTransactionId('123/verify'),
      /invalid transaction ID/i,
    );
    assert.equal(requestAttempted, false);
  } finally {
    global.fetch = originalFetch;
  }
});

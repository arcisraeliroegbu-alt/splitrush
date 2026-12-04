// Unit tests for the profit-share pricing engine, access-method rules and access-detail encryption.
// Pure functions only: no database or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const pricing = require('../src/services/pricingService');
const access = require('../src/utils/accessMethods');

const calc = (originalPrice, sellableSeats, profitBps) => pricing.calculateListingPricing({ originalPrice, sellableSeats, profitBps });

// Every amount is integer kobo and the parts always add up.
function assertConsistent(p) {
  for (const key of ['seatPrice', 'sellingPrice', 'grossProfit', 'platformFee', 'profitFeePerSeat', 'netProfit', 'totalIncome', 'joinerServiceFeePerSeat', 'joinerPaysPerSeat']) {
    assert.ok(Number.isInteger(p[key]), `${key} is integer kobo`);
  }
  assert.equal(p.seatPrice % 100, 0, 'seat price is whole naira');
  assert.equal(p.sellingPrice, p.seatPrice * p.sellableSeats);
  assert.equal(p.grossProfit, p.sellingPrice - p.originalPrice);
  assert.equal(p.platformFee, p.profitFeePerSeat * p.sellableSeats);
  assert.equal(p.netProfit, p.grossProfit - p.platformFee);
  assert.equal(p.totalIncome, p.originalPrice + p.netProfit);
  assert.equal(p.sharerEarningPerSeat, p.seatPrice - p.profitFeePerSeat);
  assert.equal(p.joinerServiceFeePerSeat % 100, 0, 'joiner service fee is whole naira');
  assert.equal(p.joinerPaysPerSeat, p.seatPrice + p.joinerServiceFeePerSeat);
  // Rounding only ever goes UP, and by less than ₦1 per seat.
  const target = p.originalPrice + Math.round((p.originalPrice * p.profitBps) / 10000);
  assert.ok(p.sellingPrice >= target);
  assert.ok(p.sellingPrice - target < 100 * p.sellableSeats);
}

test('the agreed example: ₦2,300 plan, 5 member seats, 25% profit', () => {
  const p = calc(230000, 5, 2500);
  assert.equal(p.seatPrice, 57500, 'seat ₦575');
  assert.equal(p.sellingPrice, 287500, 'selling ₦2,875');
  assert.equal(p.grossProfit, 57500, 'gross profit ₦575');
  assert.equal(p.platformFee, 5750, 'SplitRush fee ₦57.50');
  assert.equal(p.profitFeePerSeat, 1150, '₦11.50 per seat');
  assert.equal(p.netProfit, 51750, 'net profit ₦517.50');
  assert.equal(p.totalIncome, 281750, 'total income ₦2,817.50');
  assert.equal(p.joinerServiceFeePerSeat, 5700, '10% of ₦575 rounded DOWN to ₦57');
  assert.equal(p.joinerPaysPerSeat, 63200, 'joiner pays ₦632');
  assert.equal(p.sharerEarningPerSeat, 56350, 'sharer keeps ₦563.50 per seat');
  assert.equal(p.profitPercent, 25);
  assert.equal(p.platformFeePercent, 10);
  assertConsistent(p);
});

test('15% and 20% profit give lower seat prices and stay consistent', () => {
  const p15 = calc(230000, 5, 1500);
  const p20 = calc(230000, 5, 2000);
  const p25 = calc(230000, 5, 2500);
  assert.equal(p15.seatPrice, 52900, '₦2,645 / 5 = ₦529');
  assert.equal(p20.seatPrice, 55200, '₦2,760 / 5 = ₦552');
  assert.ok(p15.seatPrice < p20.seatPrice && p20.seatPrice < p25.seatPrice);
  [p15, p20, p25].forEach(assertConsistent);
});

test('seat price rounds UP to whole naira when the split is uneven', () => {
  const p = calc(1000000, 3, 2000);              // ₦12,000 / 3 = ₦4,000 exactly
  assert.equal(p.seatPrice, 400000);
  const q = calc(1000000, 7, 2000);              // ₦12,000 / 7 = ₦1,714.28… → ₦1,715
  assert.equal(q.seatPrice, 171500);
  assert.equal(q.grossProfit, 171500 * 7 - 1000000);
  assertConsistent(p);
  assertConsistent(q);
  const odd = calc(123457, 4, 1750);             // kobo in the plan price, fractional percent
  assertConsistent(odd);
});

test('profit outside 15%-25% or a malformed plan is rejected', () => {
  assert.throws(() => calc(230000, 5, 1499), /between 15% and 25%/);
  assert.throws(() => calc(230000, 5, 2501), /between 15% and 25%/);
  assert.throws(() => calc(230000, 5, 2000.5), /between 15% and 25%/);
  assert.throws(() => calc(0, 5, 2000), /no original price/);
  assert.throws(() => calc(null, 5, 2000), /no original price/);
  assert.throws(() => calc(230000, 0, 2000), /no seats/);
});

test('checkout split for a profit-share seat: sharer gets seat minus the per-seat profit fee', () => {
  const b = pricing.joinCheckoutBreakdown({ plan_price: 57500, ownership_type: 'member', pricing_model: 'profit_share', profit_fee_per_seat: 1150 });
  assert.deepEqual(b, { seatPrice: 57500, platformFee: 6850, displayPlatformFee: 5700, profitFee: 1150, total: 63200, ownerEarning: 56350 });
  assert.equal(b.platformFee + b.ownerEarning, b.total, 'nothing is lost or created');
  const official = pricing.joinCheckoutBreakdown({ plan_price: 57500, ownership_type: 'official', pricing_model: 'profit_share', profit_fee_per_seat: 1150 });
  assert.equal(official.total, 63200, 'Official Store joiners pay the same');
  assert.equal(official.ownerEarning, 0);
  assert.equal(official.platformFee, 63200, 'the whole official payment is platform revenue');
});

test('legacy listings keep their old checkout maths and have no profit summary', () => {
  const legacy = pricing.joinCheckoutBreakdown({ plan_price: 15000, ownership_type: 'member', pricing_model: 'legacy' });
  assert.deepEqual(legacy, { seatPrice: 15000, platformFee: 1500, displayPlatformFee: 1500, profitFee: 0, total: 16500, ownerEarning: 15000 });
  assert.equal(pricing.listingPricingSummary({ pricing_model: 'legacy' }), null);
  const summary = pricing.listingPricingSummary({
    pricing_model: 'profit_share', original_cost: 230000, plan_price: 57500, total_seats: 5, sellable_seats: 5, profit_bps: 2500,
    gross_profit: 57500, profit_fee_bps: 1000, profit_fee_total: 5750, profit_fee_per_seat: 1150, net_profit: 51750, selling_price: 287500,
  });
  assert.equal(summary.totalIncome, 281750);
  assert.equal(summary.joinerPaysPerSeat, 63200);
});

test('access methods: a service and a plan must both allow the method', () => {
  const service = { invitation_sharing_allowed: true, credential_sharing_allowed: true, invite_link_sharing_allowed: false };
  assert.deepEqual(access.METHODS, ['invitation', 'credentials', 'invite_link']);
  assert.ok(access.serviceAllows(service, 'invitation'));
  assert.ok(access.serviceAllows(service, 'credentials'));
  assert.ok(!access.serviceAllows(service, 'invite_link'), 'invite links need their own service approval');
  assert.ok(!access.serviceAllows(service, 'something_else'));
  assert.ok(access.planAllows({ sharing_methods: ['invitation'] }, 'invitation'));
  assert.ok(!access.planAllows({ sharing_methods: ['invitation'] }, 'credentials'));
  assert.throws(() => access.assertMethodAllowed(service, { sharing_methods: ['invitation', 'invite_link'] }, 'invite_link'));
  assert.throws(() => access.assertMethodAllowed(service, { sharing_methods: ['invitation'] }, 'credentials'));
  assert.doesNotThrow(() => access.assertMethodAllowed(service, { sharing_methods: ['invitation'] }, 'invitation'));
  assert.ok(access.isSecretMethod('credentials') && access.isSecretMethod('invite_link') && !access.isSecretMethod('invitation'));
});

test('access details are encrypted (never plain text) and survive key rotation', () => {
  const saved = { ...process.env };
  const keyV1 = crypto.randomBytes(32).toString('base64');
  const keyV2 = crypto.randomBytes(32).toString('base64');
  try {
    process.env.SUBSCRIPTION_CREDENTIALS_KEY = keyV1;
    process.env.SUBSCRIPTION_CREDENTIALS_KEY_VERSION = '1';
    delete process.env.SUBSCRIPTION_CREDENTIALS_OLD_KEYS;
    const credentials = require('../src/services/credentialService');
    const secret = { inviteLink: 'https://example.com/join/SECRET-TOKEN-123', instructions: 'Use profile 3' };
    const e = credentials.encrypt(secret);
    assert.equal(e.keyVersion, 1);
    assert.ok(!e.ciphertext.toString('utf8').includes('SECRET-TOKEN-123'), 'the link is not stored in plain text');
    assert.ok(!e.ciphertext.toString('latin1').includes('example.com'));
    const record = { ciphertext: e.ciphertext, nonce: e.nonce, auth_tag: e.authTag, key_version: 1 };
    assert.deepEqual(credentials.decrypt(record), secret);
    // Tampering is detected.
    const tampered = Buffer.from(e.ciphertext); tampered[0] ^= 1;
    assert.throws(() => credentials.decrypt({ ...record, ciphertext: tampered }), /could not be decrypted/);
    // Rotate: v2 is current, v1 is kept only to read old records.
    process.env.SUBSCRIPTION_CREDENTIALS_KEY = keyV2;
    process.env.SUBSCRIPTION_CREDENTIALS_KEY_VERSION = '2';
    process.env.SUBSCRIPTION_CREDENTIALS_OLD_KEYS = `1:${keyV1}`;
    assert.ok(credentials.needsReencryption(record));
    assert.deepEqual(credentials.decrypt(record), secret, 'old records still readable with the old key');
    assert.equal(credentials.encrypt(secret).keyVersion, 2);
    delete process.env.SUBSCRIPTION_CREDENTIALS_OLD_KEYS;
    assert.throws(() => credentials.decrypt(record), /version 1/, 'a missing old key is reported, never guessed');
  } finally {
    for (const k of ['SUBSCRIPTION_CREDENTIALS_KEY', 'SUBSCRIPTION_CREDENTIALS_KEY_VERSION', 'SUBSCRIPTION_CREDENTIALS_OLD_KEYS']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});

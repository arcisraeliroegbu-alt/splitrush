const test = require('node:test');
const assert = require('node:assert/strict');
const pricing = require('../src/services/pricingService');

test('new member checkout adds the 10% fee to the server-calculated seat price', () => {
  assert.deepEqual(pricing.joinCheckoutBreakdown({
    plan_price: 15000,
    ownership_type: 'member',
  }), {
    seatPrice: 15000,
    platformFee: 1500,
    displayPlatformFee: 1500,
    profitFee: 0,
    total: 16500,
    ownerEarning: 15000,
  });
});

test('official checkout charges the same fee without attributing earnings to an owner', () => {
  assert.deepEqual(pricing.joinCheckoutBreakdown({
    plan_price: 15000,
    ownership_type: 'official',
  }), {
    seatPrice: 15000,
    platformFee: 16500,
    displayPlatformFee: 1500,
    profitFee: 0,
    total: 16500,
    ownerEarning: 0,
  });
});

// Nigerian phone numbers typed when a member sets up their wallet account (first Add money).
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeNigerianPhone } = require('../src/utils/phone');

test('reads the common Nigerian formats into +234 and 10 digits', () => {
  for (const typed of ['08012345678', '8012345678', '2348012345678', '+2348012345678', ' +234 801 234 5678 ', '0801-234-5678', '(0801) 234 5678']) {
    assert.equal(normalizeNigerianPhone(typed), '+2348012345678', typed);
  }
});

test('refuses anything that is not a Nigerian number', () => {
  for (const typed of ['', '0801234567', '080123456789', '+2340801234567', '+448012345678', '0000000000', 'abc', '+234801234567x', 2348012345678, null]) {
    assert.equal(normalizeNigerianPhone(typed), null, String(typed));
  }
});

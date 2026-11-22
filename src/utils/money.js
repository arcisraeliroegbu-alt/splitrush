// All money maths in integer kobo. No floating-point maths on stored amounts.
const { COMMISSION_BPS, MEMBERSHIP_HOURS } = require('../config/constants');

// Round-half-up integer division: round(a / b).
const roundDiv = (a, b) => Math.floor((2 * a + b) / (2 * b));

// Splits an amount into platform commission (10%, half-up) and sharer earnings.
function splitCommission(amount) {
  const fee = roundDiv(amount * COMMISSION_BPS, 10000);
  return { fee, net: amount - fee };
}

// Refund = payment x unfulfilled hours / total hours, rounded half-up, never above the payment.
function refundForHours(amount, unfulfilledHours, totalHours = MEMBERSHIP_HOURS) {
  const hours = Math.max(0, Math.min(unfulfilledHours, totalHours));
  return Math.min(amount, roundDiv(amount * hours, totalHours));
}

const toNaira = (kobo) => kobo / 100;                  // Flutterwave speaks naira
const toKobo = (naira) => Math.round(Number(naira) * 100);
module.exports = { splitCommission, refundForHours, toNaira, toKobo, roundDiv };

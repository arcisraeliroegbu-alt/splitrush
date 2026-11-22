// The server is the only authority on price. Nothing from the browser is ever used as an amount.
const { AppError } = require('../utils/errors');
const { getSetting } = require('../config/settings');
const { splitCommission } = require('../utils/money');

async function getListingPrice(db, subscriptionId) {
  const { rows: [s] } = await db.query('SELECT plan_price, currency FROM subscriptions WHERE id = $1', [subscriptionId]);
  if (!s) throw new AppError(404, 'Listing not found');
  return s;
}

// Enforces the admin-configured min/max when a sharer creates or edits a listing.
async function assertPriceAllowed(amountKobo) {
  const [min, max] = await Promise.all([getSetting('min_listing_price'), getSetting('max_listing_price')]);
  if (!Number.isInteger(amountKobo) || amountKobo < min || amountKobo > max) {
    throw new AppError(422, `Price must be between ${min / 100} and ${max / 100} NGN`, 'PRICE_OUT_OF_RANGE');
  }
}

// Returns {amount, fee, net}: what the joiner pays, the 10% commission, the sharer's earnings.
const breakdown = (amount) => ({ amount, ...(({ fee, net }) => ({ fee, net }))(splitCommission(amount)) });
module.exports = { getListingPrice, assertPriceAllowed, breakdown };

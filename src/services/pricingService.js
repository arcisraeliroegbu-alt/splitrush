// The server is the only authority on price. Nothing from the browser is ever used as an amount.
// All maths is integer kobo / basis points (no floating point on money).
const { AppError } = require('../utils/errors');
const { getSetting } = require('../config/settings');
const { splitCommission, roundDiv } = require('../utils/money');
const { COMMISSION_BPS } = require('../config/constants');

// Business limits for the sharer's profit (agreed: 15% minimum, 25% maximum, 25% default). The
// admin settings may narrow them, never widen them.
const PROFIT_FLOOR_BPS = 1500;
const PROFIT_CEILING_BPS = 2500;
const PROFIT_FEE_BPS = COMMISSION_BPS;          // SplitRush takes 10% of the sharer's profit

async function getListingPrice(db, subscriptionId) {
  const { rows: [s] } = await db.query(
    `SELECT plan_price,currency,ownership_type,owner_id,pricing_model,profit_fee_per_seat
       FROM subscriptions WHERE id=$1`,
    [subscriptionId]);
  if (!s) throw new AppError(404, 'Listing not found');
  return s;
}

// Calculated seat prices only have a maximum (agreed): the 15-25% profit rule controls the price.
async function assertPriceAllowed(amountKobo) {
  const [min, max] = await Promise.all([getSetting('min_listing_price'), getSetting('max_listing_price')]);
  if (!Number.isInteger(amountKobo) || amountKobo < min || amountKobo > max) {
    throw new AppError(422, `Price must be between ${min / 100} and ${max / 100} NGN`, 'PRICE_OUT_OF_RANGE');
  }
}
async function assertSeatPriceWithinMaximum(amountKobo) {
  const max = await getSetting('max_listing_price');
  if (!Number.isInteger(amountKobo) || amountKobo <= 0 || amountKobo > max) {
    throw new AppError(422, `The calculated seat price is above the ₦${(max / 100).toLocaleString('en-NG')} maximum`, 'PRICE_OUT_OF_RANGE');
  }
}

// Effective profit limits: admin settings clamped to the business floor/ceiling.
async function profitLimits() {
  const [min, max, def] = await Promise.all([getSetting('profit_min_bps'), getSetting('profit_max_bps'), getSetting('profit_default_bps')]);
  const lo = Math.max(PROFIT_FLOOR_BPS, Math.min(PROFIT_CEILING_BPS, Number(min) || PROFIT_FLOOR_BPS));
  const hi = Math.min(PROFIT_CEILING_BPS, Math.max(lo, Number(max) || PROFIT_CEILING_BPS));
  const d = Math.min(hi, Math.max(lo, Number(def) || hi));
  return { minBps: lo, maxBps: hi, defaultBps: d };
}

// Converts a submitted percentage (e.g. 20 or 17.5) to basis points, rejecting anything outside
// the limits or with more than two decimals. Never trusts the browser's own maths.
async function profitBpsFrom(percent) {
  const limits = await profitLimits();
  const value = Number(percent);
  const bps = Math.round(value * 100);
  if (!Number.isFinite(value) || Math.abs(value * 100 - bps) > 1e-6) {
    throw new AppError(422, 'Enter the profit as a percentage with at most two decimals', 'INVALID_PROFIT');
  }
  if (bps < limits.minBps || bps > limits.maxBps) {
    throw new AppError(422, `Profit must be between ${limits.minBps / 100}% and ${limits.maxBps / 100}%`, 'PROFIT_OUT_OF_RANGE');
  }
  return bps;
}

// Joiner service fee on profit-share listings: 10% of the seat price, rounded DOWN to whole naira
// (agreed), so seat + fee is always a whole-naira amount a bank transfer can carry.
const profitShareServiceFee = (seatPrice) => Math.floor((seatPrice * COMMISSION_BPS) / 10000 / 100) * 100;

// The pricing model (all integer kobo):
//   gross (target)  = original x profit%          (half-up to the kobo)
//   seat price      = (original + gross) / seats, rounded UP to whole naira (bank transfers need
//                     whole naira; agreed: round up so the sharer always recovers the price)
//   selling price   = seat price x seats;  gross profit = selling price - original
//   profit fee      = 10% of gross profit, charged per seat (half-up), total = per seat x seats
//   net profit      = gross profit - profit fee;  sharer income (all seats) = original + net profit
// Example: ₦2,300, 25%, 5 seats -> seat ₦575, selling ₦2,875, fee ₦57.50, net ₦517.50, income ₦2,817.50.
function calculateListingPricing({ originalPrice, sellableSeats, profitBps, feeBps = PROFIT_FEE_BPS }) {
  if (!Number.isInteger(originalPrice) || originalPrice <= 0) throw new AppError(422, 'This plan has no original price set yet', 'PLAN_PRICE_MISSING');
  if (!Number.isInteger(sellableSeats) || sellableSeats <= 0) throw new AppError(422, 'This plan has no seats that can be sold', 'NO_SELLABLE_SEATS');
  if (!Number.isInteger(profitBps) || profitBps < PROFIT_FLOOR_BPS || profitBps > PROFIT_CEILING_BPS) {
    throw new AppError(422, `Profit must be between ${PROFIT_FLOOR_BPS / 100}% and ${PROFIT_CEILING_BPS / 100}%`, 'PROFIT_OUT_OF_RANGE');
  }
  const targetGross = roundDiv(originalPrice * profitBps, 10000);
  const targetSelling = originalPrice + targetGross;
  const seatPrice = Math.ceil(targetSelling / sellableSeats / 100) * 100;      // whole naira, rounded up
  const sellingPrice = seatPrice * sellableSeats;
  const grossProfit = sellingPrice - originalPrice;
  const profitFeePerSeat = roundDiv(grossProfit * feeBps, 10000 * sellableSeats);
  const profitFeeTotal = profitFeePerSeat * sellableSeats;
  const netProfit = grossProfit - profitFeeTotal;
  return {
    originalPrice, sellableSeats, totalSeats: sellableSeats, profitBps, profitPercent: profitBps / 100,
    grossProfit, platformFeeBps: feeBps, platformFeePercent: feeBps / 100, platformFee: profitFeeTotal, profitFeePerSeat,
    netProfit, sellingPrice, seatPrice, totalIncome: originalPrice + netProfit, sharerEarningPerSeat: seatPrice - profitFeePerSeat,
    // What each joiner pays at checkout (agreed: the 10% service fee is still added on top, rounded
    // DOWN to whole naira so bank transfers work).
    joinerServiceFeePerSeat: profitShareServiceFee(seatPrice),
    joinerPaysPerSeat: seatPrice + profitShareServiceFee(seatPrice),
  };
}

// Full breakdown for a plan, from the database only (the browser sends just the plan id and %).
async function quoteForPlan(db, planId, profitPercent) {
  const { rows: [plan] } = await db.query(
    `SELECT p.id, p.name, p.status, p.original_price, p.max_member_seats, p.billing_period, p.sharing_methods, p.region,
            sv.id AS service_id, sv.name AS service_name, sv.logo_path, sv.status AS service_status, sv.eligibility_status,
            sv.invitation_sharing_allowed, sv.credential_sharing_allowed, sv.invite_link_sharing_allowed
       FROM subscription_plans p JOIN services sv ON sv.id = p.service_id WHERE p.id = $1`, [planId]);
  if (!plan) throw new AppError(404, 'Plan not found');
  if (plan.status !== 'active' || plan.service_status !== 'active' || plan.eligibility_status !== 'approved') {
    throw new AppError(422, 'This plan is not available for sharing', 'PLAN_UNAVAILABLE');
  }
  const limits = await profitLimits();
  const profitBps = profitPercent === undefined || profitPercent === null || profitPercent === ''
    ? limits.defaultBps : await profitBpsFrom(profitPercent);
  const breakdown = calculateListingPricing({ originalPrice: Number(plan.original_price), sellableSeats: Number(plan.max_member_seats), profitBps });
  await assertSeatPriceWithinMaximum(breakdown.seatPrice);
  return { plan, limits, breakdown };
}

// Everything a new or re-priced profit-share listing stores, worked out from the plan row (locked
// FOR SHARE so its price/seats can't change mid-request) and the validated profit and method.
async function priceListingFromPlan(client, { planId, profitPercent, sharingMethod }) {
  const { assertMethodAllowed } = require('../utils/accessMethods');
  const { rows: [plan] } = await client.query(
    `SELECT p.*, sv.name AS service_name, sv.status AS service_status, sv.eligibility_status,
            sv.invitation_sharing_allowed, sv.credential_sharing_allowed, sv.invite_link_sharing_allowed
       FROM subscription_plans p JOIN services sv ON sv.id = p.service_id WHERE p.id = $1 FOR SHARE OF p`, [planId]);
  if (!plan || plan.status !== 'active') throw new AppError(422, 'Select an active subscription plan', 'PLAN_UNAVAILABLE');
  if (plan.service_status !== 'active' || plan.eligibility_status !== 'approved') {
    throw new AppError(422, 'This service is not approved for listings', 'SERVICE_NOT_APPROVED');
  }
  assertMethodAllowed(plan, plan, sharingMethod);
  const limits = await profitLimits();
  const profitBps = profitPercent === undefined ? limits.defaultBps : await profitBpsFrom(profitPercent);
  const p = calculateListingPricing({ originalPrice: Number(plan.original_price), sellableSeats: Number(plan.max_member_seats), profitBps });
  await assertSeatPriceWithinMaximum(p.seatPrice);
  return {
    plan,
    pricing: p,
    columns: {
      plan_price: p.seatPrice, original_price: p.originalPrice, total_seats: p.sellableSeats, sellable_seats: p.sellableSeats,
      pricing_model: 'profit_share', profit_bps: p.profitBps, original_cost: p.originalPrice, gross_profit: p.grossProfit,
      profit_fee_bps: p.platformFeeBps, profit_fee_per_seat: p.profitFeePerSeat, profit_fee_total: p.platformFee,
      net_profit: p.netProfit, selling_price: p.sellingPrice, billing_period: plan.billing_period,
    },
  };
}

// Pricing summary returned to the browser for a stored profit-share listing (no recalculation).
function listingPricingSummary(l) {
  if (!l || l.pricing_model !== 'profit_share') return null;
  return {
    originalPrice: Number(l.original_cost), seatPrice: Number(l.plan_price), totalSeats: l.total_seats, sellableSeats: l.sellable_seats,
    profitPercent: l.profit_bps / 100, grossProfit: Number(l.gross_profit), platformFeePercent: l.profit_fee_bps / 100,
    platformFee: Number(l.profit_fee_total), profitFeePerSeat: Number(l.profit_fee_per_seat), netProfit: Number(l.net_profit),
    sellingPrice: Number(l.selling_price), totalIncome: Number(l.original_cost) + Number(l.net_profit),
    joinerPaysPerSeat: Number(l.plan_price) + profitShareServiceFee(Number(l.plan_price)),
  };
}

// Returns {amount, fee, net}: what the joiner pays, the 10% commission, the sharer's earnings.
const breakdown = (amount) => ({ amount, ...(({ fee, net }) => ({ fee, net }))(splitCommission(amount)) });

// What a joiner pays for one seat, and how it splits (server-only). Agreed for profit-share
// listings: the joiner still pays the 10% service fee on top, AND 10% of the sharer's profit (a
// fixed amount per seat, snapshotted on the listing) goes to SplitRush. Legacy listings unchanged.
function joinCheckoutBreakdown(price) {
  const seatPrice = Number(price.plan_price);
  const profitShare = price.pricing_model === 'profit_share';
  const serviceFee = profitShare ? profitShareServiceFee(seatPrice) : roundDiv(seatPrice * COMMISSION_BPS, 10000);
  const profitFee = profitShare ? Number(price.profit_fee_per_seat) || 0 : 0;
  const official = price.ownership_type === 'official';
  return {
    seatPrice,
    platformFee: official ? seatPrice + serviceFee : serviceFee + profitFee,
    displayPlatformFee: serviceFee,
    profitFee: official ? 0 : profitFee,
    total: seatPrice + serviceFee,
    ownerEarning: official ? 0 : seatPrice - profitFee,
  };
}

module.exports = {
  getListingPrice, assertPriceAllowed, assertSeatPriceWithinMaximum, profitLimits, profitBpsFrom,
  calculateListingPricing, quoteForPlan, profitShareServiceFee, priceListingFromPlan, listingPricingSummary, breakdown, joinCheckoutBreakdown, PROFIT_FLOOR_BPS, PROFIT_CEILING_BPS, PROFIT_FEE_BPS,
};

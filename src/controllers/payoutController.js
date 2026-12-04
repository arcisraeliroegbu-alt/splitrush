// Sharer earnings: held, frozen, available, paid out, deductions and debts.
const { asyncHandler } = require('../utils/errors');
const payouts = require('../services/payoutService');

exports.earnings = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await payouts.getEarnings(req.user.id));
});
exports.protectedFunds = asyncHandler(async (req, res) => res.json(await payouts.getProtectedSummary(req.user.id)));
exports.payDebts = asyncHandler(async (req, res) => res.json(await payouts.payDebtsFromBalance(req.user.id)));

// Sharer earnings, protected funds and payout requests.
const { asyncHandler } = require('../utils/errors');
const payouts = require('../services/payoutService');

exports.earnings = asyncHandler(async (req, res) => res.json(await payouts.getEarnings(req.user.id)));
exports.protectedFunds = asyncHandler(async (req, res) => res.json(await payouts.getProtectedSummary(req.user.id)));
exports.balance = asyncHandler(async (req, res) => res.json(await payouts.getBalance(req.user.id)));
exports.list = asyncHandler(async (req, res) => res.json(await payouts.listPayouts(req.user.id)));
exports.request = asyncHandler(async (req, res) => res.status(201).json(await payouts.requestPayout(req.user.id, req.get('idempotency-key'))));

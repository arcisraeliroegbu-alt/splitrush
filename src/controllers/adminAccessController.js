// Admin actions for access delivery, cases, earnings holds and withdrawals (pages: /admin/access,
// /admin/cases, /admin/money). Business rules live in the services; this only maps requests.
const { asyncHandler } = require('../utils/errors');
const accessAdmin = require('../services/accessAdminService');
const disputes = require('../services/disputeService');
const payouts = require('../services/payoutService');
const wallet = require('../services/walletService');
const heldTransfers = require('../services/heldTransferService');

exports.resolveIncident = asyncHandler(async (req, res) => res.json(await accessAdmin.resolveIncident(req.user.id, req.params.id, req.body)));
exports.cancelOverdueSeat = asyncHandler(async (req, res) => res.json(await accessAdmin.cancelOverdueSeat(req.user.id, req.params.id, req.body.reason)));
exports.messageSharer = asyncHandler(async (req, res) => res.json(await accessAdmin.messageSharer(req.user.id, req.params.id, req.body.message)));
exports.strike = asyncHandler(async (req, res) => res.json(await accessAdmin.issueStrike(req.user.id, req.params.id, req.body.reason, req.body.disputeId)));
exports.requestEvidence = asyncHandler(async (req, res) => res.json(await disputes.requestEvidence(req.user.id, req.params.id, req.body.message)));
exports.disputeMessage = asyncHandler(async (req, res) =>
  res.status(201).json(await disputes.addMessage(req.user, req.params.id, { message: req.body.message })));
exports.holdFund = asyncHandler(async (req, res) => res.json(await payouts.holdFund(req.user.id, req.params.id, req.body.reason)));
exports.unholdFund = asyncHandler(async (req, res) => res.json(await payouts.unholdFund(req.user.id, req.params.id, req.body.reason)));
// Transfers held for review (flagged seat payments, wallet top-ups in manual review).
exports.resolveHeldPayment = asyncHandler(async (req, res) =>
  res.json(await heldTransfers.resolvePayment(req.user.id, req.params.id, req.body.action, req.body.note)));
exports.resolveHeldDeposit = asyncHandler(async (req, res) =>
  res.json(await heldTransfers.resolveDeposit(req.user.id, req.params.id, req.body.action, req.body.note)));
exports.resolveHeldPaystackDeposit = asyncHandler(async (req, res) =>
  res.json(await heldTransfers.resolvePaystackDeposit(req.user.id, req.params.id, req.body.action, req.body.note)));
exports.reviewWithdrawal = asyncHandler(async (req, res) =>
  res.json(await wallet.reviewWithdrawal(req.user.id, req.params.id, req.body.action, req.body.note)));
exports.resolveWithdrawal = asyncHandler(async (req, res) =>
  res.json(await wallet.resolveUncertainWithdrawal(req.user.id, req.params.id, req.body.outcome, req.body.note)));

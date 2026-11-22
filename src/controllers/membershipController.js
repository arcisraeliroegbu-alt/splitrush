// Joiner and sharer actions on memberships. Every action re-checks ownership inside the service.
const { asyncHandler } = require('../utils/errors');
const memberships = require('../services/membershipService');
const payments = require('../services/paymentService');

exports.list = asyncHandler(async (req, res) => res.json(await memberships.listForUser(req.user.id)));
exports.invitationSent = asyncHandler(async (req, res) => res.json(await memberships.markInvitationSent(req.user.id, req.params.id)));
exports.confirmAccess = asyncHandler(async (req, res) => res.json(await memberships.confirmAccess(req.user.id, req.params.id)));
exports.reportAccess = asyncHandler(async (req, res) => res.status(201).json(await memberships.reportAccess(req.user.id, req.params.id, req.body)));
exports.accessRestored = asyncHandler(async (req, res) => res.json(await memberships.markAccessRestored(req.user.id, req.params.id)));
exports.accessCheck = asyncHandler(async (req, res) => res.json(await memberships.answerAccessCheck(req.user.id, req.params.id, req.body)));
exports.cancel = asyncHandler(async (req, res) => res.json(await memberships.cancelVoluntary(req.user.id, req.params.id)));
exports.cancelNoDelivery = asyncHandler(async (req, res) => res.json(await memberships.cancelNoDelivery(req.user.id, req.params.id)));
// Renew starts a NEW payment only; the membership is extended later, after the backend verifies it.
exports.renew = asyncHandler(async (req, res) => res.status(201).json(await payments.startRenewalCheckout({ userId: req.user.id, membershipId: req.params.id })));

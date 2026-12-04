// Joiner and sharer actions on memberships. Every action re-checks ownership inside the service.
const { asyncHandler } = require('../utils/errors');
const memberships = require('../services/membershipService');
const wallet = require('../services/walletService');

exports.list = asyncHandler(async (req, res) => res.json(await memberships.listForUser(req.user.id)));
exports.detail = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await memberships.getJoinerDetail(req.user.id, req.params.id));
});
exports.updateInviteEmail = asyncHandler(async (req, res) => res.json(await memberships.updateInviteEmail(req.user.id, req.params.id, req.body.email)));
exports.invitationSent = asyncHandler(async (req, res) => res.json(await memberships.markInvitationSent(req.user.id, req.params.id)));
exports.confirmAccess = asyncHandler(async (req, res) => res.json(await memberships.confirmAccess(req.user.id, req.params.id)));
exports.reportAccess = asyncHandler(async (req, res) => res.status(201).json(await memberships.reportAccess(req.user.id, req.params.id, req.body)));
exports.accessRestored = asyncHandler(async (req, res) => res.json(await memberships.markAccessRestored(req.user.id, req.params.id)));
exports.reply = asyncHandler(async (req, res) => res.json(await memberships.replyToReport(req.user.id, req.params.id, req.body.note)));
exports.wait = asyncHandler(async (req, res) => res.json(await memberships.chooseWait(req.user.id, req.params.id)));
exports.leave = asyncHandler(async (req, res) => res.json(await memberships.leaveSeat(req.user.id, req.params.id)));
exports.accessCheck = asyncHandler(async (req, res) => res.json(await memberships.answerAccessCheck(req.user.id, req.params.id, req.body)));
exports.cancel = asyncHandler(async (req, res) => res.json(await memberships.cancelVoluntary(req.user.id, req.params.id)));
exports.cancelNoDelivery = asyncHandler(async (req, res) => res.json(await memberships.cancelNoDelivery(req.user.id, req.params.id)));
// Renewal: same price and payment methods as joining. Nothing is extended until payment is verified
// (wallet payments are verified internally in the same transaction).
exports.renewalQuote = asyncHandler(async (req, res) => res.json(await wallet.renewalQuote(req.user.id, req.params.id)));
exports.renew = asyncHandler(async (req, res) => {
  if (req.body.method === 'wallet') return res.status(201).json(await wallet.renewWithWallet(req.user.id, req.params.id));
  return res.status(201).json(await wallet.startDynamicBankTransfer(req.user.id, null, null, true, { renewalMembershipId: req.params.id }));
});

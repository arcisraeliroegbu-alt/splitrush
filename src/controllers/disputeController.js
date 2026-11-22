// Participant-facing dispute endpoints (joiner opens/appeals, sharer responds, both add evidence).
const { asyncHandler } = require('../utils/errors');
const disputes = require('../services/disputeService');

exports.open = asyncHandler(async (req, res) => res.status(201).json(await disputes.openDispute(req.user.id, req.body)));
exports.get = asyncHandler(async (req, res) => res.json(await disputes.getDetail(req.user, req.params.id)));
exports.message = asyncHandler(async (req, res) => res.status(201).json(await disputes.addMessage(req.user, req.params.id, req.body)));
exports.respond = asyncHandler(async (req, res) => res.json(await disputes.respond(req.user.id, req.params.id, req.body.message)));
exports.appeal = asyncHandler(async (req, res) => res.json(await disputes.appeal(req.user.id, req.params.id, req.body.reason)));

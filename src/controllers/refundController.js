// Admin confirmation of refunds that automatic dispute rules proposed.
const { asyncHandler } = require('../utils/errors');
const refunds = require('../services/refundService');

exports.approve = asyncHandler(async (req, res) => res.json(await refunds.approve(req.user.id, req.params.id)));
exports.reject = asyncHandler(async (req, res) => res.json(await refunds.reject(req.user.id, req.params.id, req.body.reason)));

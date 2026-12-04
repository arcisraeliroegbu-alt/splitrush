// Credits approved refunds to the joiner's SplitRush wallet (backstop for any refund not credited
// straight after its transaction). Duplicate-safe: see refundService.processRefund.
const refunds = require('../services/refundService');
exports.run = () => refunds.processApproved();

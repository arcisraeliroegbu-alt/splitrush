// Applies the automatic rule to disputes where the sharer did not respond within 48 hours.
const disputes = require('../services/disputeService');
exports.run = () => disputes.autoResolveDue();

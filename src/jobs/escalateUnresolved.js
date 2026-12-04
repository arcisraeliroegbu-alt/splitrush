// Turns problems nobody resolved (and seats never delivered) into SplitRush cases once the paid
// period and its 48-hour window end, so a sharer's earning is never frozen indefinitely.
const memberships = require('../services/membershipService');
exports.run = () => memberships.escalateUnresolved();

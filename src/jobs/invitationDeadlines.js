// Flags seats whose sharer missed the 12-hour delivery deadline so the joiner can cancel for a full refund.
const memberships = require('../services/membershipService');
exports.run = () => memberships.flagOverdueInvitations();

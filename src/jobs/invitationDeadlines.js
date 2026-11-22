// Flags memberships whose sharer missed the 6-hour invitation deadline so the joiner can claim an automatic refund.
const memberships = require('../services/membershipService');
exports.run = () => memberships.flagOverdueInvitations();

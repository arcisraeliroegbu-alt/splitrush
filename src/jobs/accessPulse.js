// Day-10 / day-20 / expiry access prompts and confirmation reminders.
const memberships = require('../services/membershipService');
exports.run = () => memberships.sendAccessPulses();

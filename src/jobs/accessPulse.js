// Day-10 / day-20 / expiry prompts, confirmation reminders, 72h auto-confirm and fix-window notices.
const memberships = require('../services/membershipService');
exports.run = () => memberships.sendAccessPulses();

// Marks memberships expired (starting the 48h dispute window) and closes them after the window.
const memberships = require('../services/membershipService');
exports.run = () => memberships.expireDue();

// Marks earnings payable only when expiry, the 48h window, holdbacks, disputes and refunds are all clear.
const payouts = require('../services/payoutService');
exports.run = () => payouts.evaluateFundsRelease();

// Sends admin-approved withdrawals, only while PAYOUTS_ENABLED=true. Uncertain transfers are never retried here.
const wallet = require('../services/walletService');
exports.run = () => wallet.processApprovedWithdrawals();

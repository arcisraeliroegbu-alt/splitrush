// Withdrawals (design/WITHDRAWALS.md Part 8, W9): every 10 minutes, send what is due and settle
// transfers whose webhook was late or lost, through the same state machine as webhooks.
const withdrawals = require('../services/withdrawalService');

exports.run = () => withdrawals.reconcile();

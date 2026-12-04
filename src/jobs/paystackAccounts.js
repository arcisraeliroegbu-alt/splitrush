// Paystack wallet accounts: sends queued/retry account requests, activates accounts whose webhook was
// missed (by reading the customer record), and requeries recently used accounts for missed deposits.
// Does nothing unless PAYSTACK_SECRET_KEY is set. Every step is idempotent.
const funding = require('../services/paystackFundingService');

exports.run = () => funding.reconcile();

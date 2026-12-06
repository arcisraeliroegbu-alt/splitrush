// Payout-account switch-over (design/WITHDRAWALS.md v2.0 §5): a verified replacement account whose 24h
// wait has passed becomes the account withdrawals are paid into. The same check also runs whenever a
// member's withdraw status or Settings are read, so this job only catches members who aren't online.
const payoutAccounts = require('../services/payoutAccountService');

exports.run = () => payoutAccounts.activateDue();

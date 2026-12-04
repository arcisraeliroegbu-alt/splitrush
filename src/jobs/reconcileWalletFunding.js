// Catches missed wallet-funding webhooks and moves dedicated-account deposits through
// verification -> sweep -> credit. Every step re-verifies with Flutterwave and is idempotent.
const wallet = require('../services/walletService');

exports.run = () => wallet.reconcileWalletFunding();

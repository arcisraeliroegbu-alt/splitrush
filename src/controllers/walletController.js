const { asyncHandler } = require('../utils/errors');
const wallet = require('../services/walletService');
const paystackFunding = require('../services/paystackFundingService');

exports.get = asyncHandler(async (req, res) => res.json(await wallet.getWallet(req.user.id)));
exports.provisionVirtualAccount = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.provisionPayoutSubaccount(req.user.id)));
exports.payWithWallet = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.payWithWallet(
    req.user.id, req.body.subscriptionId, req.body.joinRequestId, req.body.termsAccepted, req.body.inviteEmail,
  )));
exports.startBankTransfer = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.startDynamicBankTransfer(
    req.user.id, req.body.subscriptionId, req.body.joinRequestId, req.body.termsAccepted, { inviteEmail: req.body.inviteEmail },
  )));
exports.startFunding = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.startWalletFunding(req.user.id, req.body.amount)));
exports.dedicatedAccount = asyncHandler(async (req, res) =>
  res.json(await paystackFunding.accountStatus(req.user.id)));
exports.setupDedicatedAccount = asyncHandler(async (req, res) =>
  res.status(202).json(await paystackFunding.setupAccount(req.user.id, req.body)));
exports.dedicatedAccountIntent = asyncHandler(async (req, res) =>
  res.json(await paystackFunding.fundingIntent(req.user.id, req.body.amount)));
exports.dedicatedAccountRequery = asyncHandler(async (req, res) =>
  res.json(await paystackFunding.requestRequery(req.user.id)));
exports.dedicatedAccountCheck = asyncHandler(async (req, res) =>
  res.json(await paystackFunding.checkForDeposits(req.user.id)));
exports.fundingStatus = asyncHandler(async (req, res) =>
  res.json(await wallet.getWalletFundingStatus(req.user.id, req.params.id)));
exports.cancelFunding = asyncHandler(async (req, res) =>
  res.json(await wallet.cancelWalletFunding(req.user.id, req.params.id)));
exports.cancelBankTransfer = asyncHandler(async (req, res) =>
  res.json(await wallet.cancelBankTransfer(req.user.id, req.params.id)));
exports.addWithdrawalAccount = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.addWithdrawalAccount(req.user.id, req.body)));
exports.withdraw = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.withdraw(req.user.id, req.body.accountId, req.body.amount, req.get('idempotency-key'), req.body.source)));
exports.banks = asyncHandler(async (req, res) => res.json(await wallet.listBanks()));
exports.withdrawalAccounts = asyncHandler(async (req, res) => res.json(await wallet.listWithdrawalAccounts(req.user.id)));

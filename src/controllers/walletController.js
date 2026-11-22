const { asyncHandler } = require('../utils/errors');
const wallet = require('../services/walletService');

exports.get = asyncHandler(async (req, res) => res.json(await wallet.getWallet(req.user.id)));
exports.provisionVirtualAccount = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.provisionStaticVirtualAccount(req.user.id, req.body)));
exports.payWithWallet = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.payWithWallet(req.user.id, req.body.subscriptionId, req.body.joinRequestId, req.get('idempotency-key'))));
exports.startBankTransfer = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.startDynamicBankTransfer(req.user.id, req.body.subscriptionId, req.body.joinRequestId)));
exports.addWithdrawalAccount = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.addWithdrawalAccount(req.user.id, req.body)));
exports.withdraw = asyncHandler(async (req, res) =>
  res.status(201).json(await wallet.withdraw(req.user.id, req.body.accountId, req.body.amount, req.get('idempotency-key'))));

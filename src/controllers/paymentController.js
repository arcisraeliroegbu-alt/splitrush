// Payment endpoints. The webhook is the only place Flutterwave talks to us.
const { AppError, asyncHandler } = require('../utils/errors');
const flw = require('../config/flutterwave');
const payments = require('../services/paymentService');

exports.initialize = asyncHandler(async (req, res) =>
  res.status(201).json(await payments.startCheckout({
    userId: req.user.id,
    subscriptionId: req.body.subscriptionId,
    joinRequestId: req.body.joinRequestId,
    termsAccepted: req.body.termsAccepted,
  })));

exports.status = asyncHandler(async (req, res) => res.json(await payments.getStatus(req.user.id, req.params.id)));

exports.webhook = asyncHandler(async (req, res) => {
  // Step 1: authenticate the sender with the shared secret hash (constant-time compare).
  if (!flw.verifySignature(req.get('verif-hash'))) throw new AppError(401, 'Invalid signature');
  await payments.processWebhook(req.body);   // Step 2: handler re-verifies with Flutterwave and is idempotent
  res.sendStatus(200);                       // 200 stops Flutterwave retrying
});

// Paystack webhook. Authenticated by x-paystack-signature (HMAC-SHA512 of the raw body with the secret
// key), not by cookies/CSRF. Every money effect is then re-verified with Paystack's API.
const { AppError, asyncHandler } = require('../utils/errors');
const paystack = require('../config/paystack');
const funding = require('../services/paystackFundingService');

exports.webhook = asyncHandler(async (req, res) => {
  if (!paystack.verifySignature(req.rawBody, req.get('x-paystack-signature'))) throw new AppError(401, 'Invalid signature');
  await funding.processWebhookEvent(req.body);
  res.sendStatus(200);                        // 200 stops Paystack retrying; an error makes it retry
});

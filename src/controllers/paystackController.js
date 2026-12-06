// Paystack webhook (one URL per mode; dedicated-account wallet top-ups). No cookies or CSRF: it is
// verified with the Paystack-Signature header and the webhook signing secret (W10). Only while that
// header is absent, the deprecated x-paystack-signature is accepted and logged (remove once every
// delivery is signed the new way). Every money effect is then re-verified with Paystack's API.
// Withdrawals are paid by hand (design/WITHDRAWALS.md v2.0): there is no transfer approval URL and
// transfer events are only recorded.
const { AppError, asyncHandler } = require('../utils/errors');
const paystack = require('../config/paystack');
const funding = require('../services/paystackFundingService');

exports.webhook = asyncHandler(async (req, res) => {
  const check = paystack.verifyWebhook(req.rawBody, {
    signature: req.get('paystack-signature'),
    legacy: req.get('x-paystack-signature'),
  });
  if (!check.ok) {
    console.warn(`[paystack] webhook rejected: ${check.reason}`);          // never the body
    throw new AppError(401, 'Invalid signature');
  }
  if (check.method === 'legacy') console.warn('[paystack] webhook verified with the deprecated x-paystack-signature');
  await funding.processWebhookEvent(req.body);
  res.sendStatus(200);                        // 200 stops Paystack retrying; an error makes it retry
});

// Paystack webhooks and the transfer approval URL. Neither uses cookies or CSRF.
//   Webhook (one URL per mode for dedicated-account deposits AND transfers): verified with the
//   Paystack-Signature header and the webhook signing secret (W10). Only while that header is absent,
//   the deprecated x-paystack-signature is accepted and logged (remove once every delivery is signed
//   the new way). Every money effect is then re-verified with Paystack's API.
//   Approval URL (W4): Paystack asks before sending each transfer. The request IS signed like webhooks
//   (seen in test mode), so the signature is checked first; then it is approved only if it matches a
//   withdrawal we created (design/WITHDRAWALS.md Part 6). Any doubt answers 400 (Paystack rejects the
//   transfer and the money is returned to the member).
const { AppError, asyncHandler } = require('../utils/errors');
const paystack = require('../config/paystack');
const funding = require('../services/paystackFundingService');
const withdrawals = require('../services/withdrawalService');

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

exports.transferApproval = asyncHandler(async (req, res) => {
  const check = paystack.verifyWebhook(req.rawBody, {
    signature: req.get('paystack-signature'),
    legacy: req.get('x-paystack-signature'),
  });
  if (!check.ok) {
    console.warn(`[paystack] transfer approval refused: signature ${check.reason}`);
    return res.status(400).json({});
  }
  if (check.method === 'legacy') console.warn('[paystack] transfer approval verified with the deprecated x-paystack-signature');
  const result = await withdrawals.approvalCheck(req.body || {});
  console.info(`[paystack] transfer approval ${result.approved ? 'approved' : 'rejected'}: ${result.reason}`);
  res.status(result.approved ? 200 : 400).json({});
});

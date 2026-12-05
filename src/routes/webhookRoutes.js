// No authenticate/CSRF here: each provider authenticates its webhooks instead.
//   Flutterwave: the secret-hash header (verif-hash).
//   Paystack: Paystack-Signature with the webhook signing secret (logged fallback to the deprecated
//   x-paystack-signature), over the raw body kept by express.json in src/app.js.
//   Paystack transfer approval URL: unsigned by Paystack, so it only approves transfers that match a
//   withdrawal we created; rate-limited and logged.
const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const c = require('../controllers/paymentController');
const paystack = require('../controllers/paystackController');

const approvalLimit = rateLimit({
  windowMs: 60 * 1000, limit: 600, standardHeaders: false, legacyHeaders: false,
  handler: (_req, res) => { console.warn('[paystack] transfer approval rate limit hit'); res.status(429).json({}); },
});

router.post('/flutterwave', c.webhook);
router.post('/paystack', paystack.webhook);
router.post('/paystack/transfer-approval', approvalLimit, paystack.transferApproval);
module.exports = router;

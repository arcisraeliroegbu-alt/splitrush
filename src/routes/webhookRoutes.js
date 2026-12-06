// No authenticate/CSRF here: each provider authenticates its webhooks instead.
//   Flutterwave: the secret-hash header (verif-hash).
//   Paystack: Paystack-Signature with the webhook signing secret (logged fallback to the deprecated
//   x-paystack-signature), over the raw body kept by express.json in src/app.js.
// Withdrawals are paid by hand (design/WITHDRAWALS.md v2.0): no Paystack transfer approval URL.
const router = require('express').Router();
const c = require('../controllers/paymentController');
const paystack = require('../controllers/paystackController');

router.post('/flutterwave', c.webhook);
router.post('/paystack', paystack.webhook);
module.exports = router;

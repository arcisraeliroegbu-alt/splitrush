// No authenticate/CSRF here: each provider authenticates its webhooks instead.
//   Flutterwave: the secret-hash header (verif-hash).
//   Paystack: x-paystack-signature, an HMAC of the raw body (kept by express.json in src/app.js).
const router = require('express').Router();
const c = require('../controllers/paymentController');
const paystack = require('../controllers/paystackController');
router.post('/flutterwave', c.webhook);
router.post('/paystack', paystack.webhook);
module.exports = router;

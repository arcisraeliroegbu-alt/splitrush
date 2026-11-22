// No authenticate/CSRF here: Flutterwave authenticates with the secret-hash header instead.
const router = require('express').Router();
const c = require('../controllers/paymentController');
router.post('/flutterwave', c.webhook);
module.exports = router;

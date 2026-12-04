const router = require('express').Router();
const c = require('../controllers/payoutController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const idempotency = require('../middleware/idempotency');

// Sharer earnings (users only ever see their OWN money: every query filters by req.user.id).
// Cash-out happens only through reviewed wallet withdrawals (/api/wallet/withdrawals).
router.use(authenticate, authorize('user'));
router.get('/earnings', c.earnings);
router.get('/protected-funds', c.protectedFunds);
router.post('/debts/pay', idempotency, c.payDebts);
module.exports = router;

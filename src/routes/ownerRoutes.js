const router = require('express').Router();
const c = require('../controllers/payoutController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const idempotency = require('../middleware/idempotency');

router.use(authenticate, authorize('sharer')); // sharers only see their OWN money (queries filter by req.user.id)
router.get('/earnings', c.earnings);
router.get('/protected-funds', c.protectedFunds);
router.get('/available-balance', c.balance);
router.get('/payouts', c.list);
router.post('/payouts', idempotency, c.request);
module.exports = router;

const router = require('express').Router();
const { z } = require('zod');
const c = require('../controllers/paymentController');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');

router.use(authenticate);
// NOTE: the body has NO amount field. The price always comes from the database.
router.post('/initialize', idempotency, validate(z.object({
  subscriptionId: z.string().uuid(),
  joinRequestId: z.string().uuid().optional(),
  termsAccepted: z.literal(true),
})), c.initialize);
router.get('/:id/status', validate(z.object({ id: z.string().uuid() }), 'params'), c.status);
module.exports = router;

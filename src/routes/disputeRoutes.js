const router = require('express').Router();
const { z } = require('zod');
const c = require('../controllers/disputeController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');

router.use(authenticate);
const idParam = validate(z.object({ id: z.string().uuid() }), 'params');
const open = z.object({
  membershipId: z.string().uuid(),
  reason: z.enum(['no_access', 'access_stopped', 'removed_by_sharer', 'sharer_cancelled_subscription', 'wrong_plan_or_service', 'other_fulfilment_failure']), // no "changed my mind" option exists
  description: z.string().min(20).max(4000),
  startedAt: z.string().datetime().optional(),
});
const message = z.object({ message: z.string().min(1).max(4000), attachmentReference: z.string().max(300).optional() });

router.post('/', authorize('joiner', 'sharer'), validate(open), c.open);
router.get('/:id', idParam, c.get);
router.post('/:id/messages', idParam, validate(message), c.message);
router.post('/:id/respond', authorize('sharer'), idParam, validate(z.object({ message: z.string().min(1).max(4000) })), c.respond);
router.post('/:id/appeal', idParam, validate(z.object({ reason: z.string().min(10).max(2000) })), c.appeal);
module.exports = router;

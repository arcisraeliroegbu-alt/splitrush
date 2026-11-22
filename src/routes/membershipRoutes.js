const router = require('express').Router();
const { z } = require('zod');
const c = require('../controllers/membershipController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');

router.use(authenticate);
const idParam = validate(z.object({ id: z.string().uuid() }), 'params');
const report = z.object({ description: z.string().min(5).max(2000), startedAt: z.string().datetime().optional() });
const check = z.object({ checkType: z.enum(['day10', 'day20', 'expiry']), response: z.enum(['yes', 'no']) });

router.get('/', c.list);
router.post('/:id/invitation-sent', authorize('sharer'), idParam, c.invitationSent);
router.post('/:id/access-restored', authorize('sharer'), idParam, c.accessRestored);
router.post('/:id/confirm-access', idParam, c.confirmAccess);
router.post('/:id/report-access', idParam, validate(report), c.reportAccess);
router.post('/:id/access-check', idParam, validate(check), c.accessCheck);
router.post('/:id/cancel', idParam, c.cancel);
router.post('/:id/cancel-no-delivery', idParam, idempotency, c.cancelNoDelivery);
router.post('/:id/renew', idParam, idempotency, c.renew);
module.exports = router;

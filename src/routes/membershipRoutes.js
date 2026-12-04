const router = require('express').Router();
const { z } = require('zod');
const c = require('../controllers/membershipController');
const credentialController = require('../controllers/credentialController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');

router.use(authenticate);
const idParam = validate(z.object({ id: z.string().uuid() }), 'params');
const report = z.object({
  reason: z.enum(['never_received', 'invite_missing', 'login_wrong', 'lost_access', 'wrong_plan', 'other']),
  description: z.string().trim().min(5).max(2000),
  startedAt: z.string().datetime().optional(),
});
const check = z.object({ checkType: z.enum(['day10', 'day20', 'expiry']), response: z.enum(['yes', 'no']) });

router.get('/', c.list);
router.get('/:id', idParam, c.detail);
router.get('/:id/credentials', idParam, credentialController.getForMembership);
router.patch('/:id/invite-email', idParam, validate(z.object({ email: z.string().trim().toLowerCase().email().max(254) })), c.updateInviteEmail);
router.post('/:id/invitation-sent', authorize('user'), idParam, c.invitationSent);
router.post('/:id/access-restored', authorize('user'), idParam, c.accessRestored);
router.post('/:id/reply', authorize('user'), idParam, validate(z.object({ note: z.string().trim().min(1).max(1000) })), c.reply);
router.post('/:id/confirm-access', idParam, c.confirmAccess);
router.post('/:id/report-access', idParam, validate(report), c.reportAccess);
router.post('/:id/wait', idParam, c.wait);
router.post('/:id/leave', idParam, idempotency, c.leave);
router.post('/:id/access-check', idParam, validate(check), c.accessCheck);
router.post('/:id/cancel', idParam, c.cancel);
router.post('/:id/cancel-no-delivery', idParam, idempotency, c.cancelNoDelivery);
router.get('/:id/renewal-quote', idParam, c.renewalQuote);
router.post('/:id/renew', idParam, idempotency, validate(z.object({ method: z.enum(['wallet', 'bank_transfer']) })), c.renew);
module.exports = router;

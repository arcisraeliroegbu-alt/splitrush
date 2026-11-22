const router = require('express').Router();
const { z } = require('zod');
const c = require('../controllers/subscriptionController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');

const idParam = validate(z.object({ id: z.string().uuid() }), 'params');
const createSchema = z.object({
  serviceId: z.string().uuid(),
  title: z.string().min(3).max(120),
  description: z.string().max(2000).optional(),
  planPrice: z.number().int().positive(),            // kobo
  totalSeats: z.number().int().min(1).max(20),
  approvalMode: z.enum(['automatic', 'manual']),
  providerAttestation: z.literal(true),               // sharer must confirm they may invite people under their plan terms
  accessInstructions: z.string().max(2000).optional(), // instructions only: never passwords
});
const updateSchema = z.object({
  title: z.string().min(3).max(120).optional(), description: z.string().max(2000).optional(),
  planPrice: z.number().int().positive().optional(), totalSeats: z.number().int().min(1).max(20).optional(),
  status: z.enum(['active', 'paused', 'closed']).optional(),
});

router.get('/services', c.listServices);
router.get('/subscriptions', c.list);
router.get('/subscriptions/:id', idParam, c.get);
router.post('/subscriptions', authenticate, authorize('sharer', 'admin'), validate(createSchema), c.create);
router.patch('/subscriptions/:id', authenticate, idParam, validate(updateSchema), c.update);   // owner/admin check is in the controller
router.post('/subscriptions/:id/join', authenticate, idParam, idempotency, c.join);
router.post('/join-requests/:id/approve', authenticate, authorize('sharer'), idParam, c.approveRequest);
router.post('/join-requests/:id/reject', authenticate, authorize('sharer'), idParam, c.rejectRequest);
module.exports = router;

const router = require('express').Router();
const { z } = require('zod');
const admin = require('../controllers/adminController');
const refunds = require('../controllers/refundController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');

router.use(authenticate, authorize('admin'));        // every admin route requires the admin role
const id = validate(z.object({ id: z.string().uuid() }), 'params');
const reason = validate(z.object({ reason: z.string().min(10).max(2000) }));
const decision = z.object({ decision: z.enum(['full', 'partial', 'none']), reason: z.string().min(10).max(2000) }); // reason mandatory; NO amount field: backend calculates it
const review = z.object({
  planTier: z.string().min(1), termsUrl: z.string().url(), clauseReference: z.string().min(3),
  sharingAllowed: z.boolean(), unrelatedUsersAllowed: z.boolean(), commercialAllowed: z.boolean(), invitationsSupported: z.boolean(),
});

router.get('/dashboard', admin.dashboard);
router.get('/disputes', admin.listDisputes);
router.post('/disputes/:id/review', id, admin.reviewDispute);
router.post('/disputes/:id/decision', id, validate(decision), admin.decideDispute);
router.post('/disputes/:id/reopen', id, reason, admin.reopenDispute);
router.post('/refunds/:id/approve', id, refunds.approve);
router.post('/refunds/:id/reject', id, reason, refunds.reject);
router.post('/payouts/:id/process', id, validate(z.object({ action: z.enum(['approve', 'reject']) })), admin.processPayout);
router.post('/services', validate(z.object({ name: z.string().min(2).max(80), sharingRules: z.string().max(2000).optional() })), admin.createService);
router.post('/services/:id/review', id, validate(review), admin.reviewService);
router.post('/services/:id/suspend', id, reason, admin.suspendService);
router.post('/sharers/:id/verify', id, validate(z.object({ status: z.enum(['pending', 'verified', 'rejected']), kycReference: z.string().optional(), payoutAccountReference: z.string().optional() })), admin.verifySharer);
router.post('/sharers/:id/tier', id, validate(z.object({ tier: z.enum(['new', 'established', 'restricted', 'suspended', 'banned']).nullable() })), admin.overrideTier);
router.patch('/settings', validate(z.record(z.number())), admin.updateSettings);
module.exports = router;

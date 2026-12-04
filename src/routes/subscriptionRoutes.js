const router = require('express').Router();
const { z } = require('zod');
const c = require('../controllers/subscriptionController');
const listingAdmin = require('../controllers/adminListingController');
const credentialController = require('../controllers/credentialController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');
const { singleUpload } = require('../middleware/uploads');

const idParam = validate(z.object({ id: z.string().uuid() }), 'params');
// Access details for Password (login) and Invite link listings. Encrypted by the server; the
// listing's method decides which fields are kept (credentialService.accessValueFor).
const accessDetailsSchema = z.object({
  username: z.string().max(500).optional(),
  password: z.string().max(2000).optional(),
  inviteLink: z.string().trim().url().max(2000).refine((v) => v.toLowerCase().startsWith('https://'), { message: 'Invite links must start with https://' }).optional(),
  instructions: z.string().max(2000).optional(),
}).strict();
const credentialsSchema = accessDetailsSchema.refine((value) => Object.values(value).some((item) => item && item.trim()), {
  message: 'Enter at least one credential or access instruction',
});
// The browser sends identifiers and choices only. Prices, seats and fees are calculated on the
// server from the plan (pricingService); any price/seat field sent is rejected by .strict().
const createSchema = z.object({
  planId: z.string().uuid(),
  profitPercent: z.number().min(0).max(100).optional(),   // validated against the 15-25% limits on the server
  title: z.string().trim().min(3).max(120).optional(),
  description: z.string().max(2000).optional(),
  approvalMode: z.enum(['automatic', 'manual']),
  sharingMethod: z.enum(['invitation', 'credentials', 'invite_link']),
  providerAttestation: z.literal(true),               // sharer must confirm they may invite people under their plan terms
  accessInstructions: z.string().max(2000).optional(), // instructions only: never passwords
  accessDetails: accessDetailsSchema.optional(),       // Password / Invite link listings: required, stored encrypted
}).strict();
const updateSchema = z.object({
  title: z.string().min(3).max(120).optional(), description: z.string().max(2000).optional(),
  planPrice: z.number().int().positive().optional(), totalSeats: z.number().int().min(1).max(20).optional(), // legacy listings only
  profitPercent: z.number().min(0).max(100).optional(),                                                     // profit-share listings
  status: z.enum(['paused', 'closed']).optional(),
});
// Shared login (username/password) or an invite link, depending on the listing's access method.


router.get('/services', c.listServices);
router.get('/plans/:id/pricing', authenticate, idParam, validate(z.object({ profitPercent: z.coerce.number().min(0).max(100).optional() }), 'query'), c.quote);
router.get('/subscriptions/bookmarks', authenticate, c.listBookmarks);
router.get('/subscriptions', c.list);
router.get('/subscriptions/:id', idParam, c.get);
router.post('/subscriptions', authenticate, authorize('user', 'admin'), validate(createSchema), c.create);
router.patch('/subscriptions/:id', authenticate, idParam, validate(updateSchema), c.update);
router.put('/subscriptions/:id/bookmark', authenticate, idParam, c.addBookmark);
router.delete('/subscriptions/:id/bookmark', authenticate, idParam, c.removeBookmark);
router.post('/subscriptions/:id/evidence', authenticate, idParam, singleUpload('file'), listingAdmin.uploadEvidence);
router.put('/subscriptions/:id/credentials', authenticate, idParam, validate(credentialsSchema), credentialController.set);
router.post('/subscriptions/:id/join', authenticate, idParam, idempotency, validate(z.object({
  termsAccepted: z.literal(true),
})), c.join);
router.post('/join-requests/:id/approve', authenticate, authorize('user'), idParam, c.approveRequest);
router.post('/join-requests/:id/reject', authenticate, authorize('user'), idParam, c.rejectRequest);
module.exports = router;

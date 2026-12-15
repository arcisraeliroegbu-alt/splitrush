const router = require('express').Router();
const { z } = require('zod');
const admin = require('../controllers/adminController');
const catalog = require('../controllers/adminCatalogController');
const listings = require('../controllers/adminListingController');
const accounts = require('../controllers/adminAccountController');
const refunds = require('../controllers/refundController');
const access = require('../controllers/adminAccessController');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const { singleUpload } = require('../middleware/uploads');
const { accessDetailsSchema } = require('../utils/accessDetailsSchema');
// Admins never act on their own account, listings, cases, refunds, earnings or withdrawals.
const notOwn = require('../middleware/noSelfReview');
const contactService = require('../services/contactService');
const { asyncHandler } = require('../utils/errors');

router.use(authenticate, authorize('admin'));        // every admin route requires the admin role
const id = validate(z.object({ id: z.string().uuid() }), 'params');
const reason = validate(z.object({ reason: z.string().min(10).max(2000) }));
const decision = z.object({ decision: z.enum(['full', 'partial', 'partial_claimed', 'none']), reason: z.string().min(10).max(2000) }); // reason mandatory; NO amount field: backend calculates it
const review = z.object({
  planTier: z.string().min(1), termsUrl: z.string().url(), clauseReference: z.string().min(3),
  sharingAllowed: z.boolean(), unrelatedUsersAllowed: z.boolean(), commercialAllowed: z.boolean(), invitationsSupported: z.boolean(),
  credentialSharingAllowed: z.boolean().optional().default(false),
  inviteLinksAllowed: z.boolean().optional().default(false),
});
const categorySchema = z.object({
  name: z.string().min(2).max(80), slug: z.string().max(90).optional(),
  description: z.string().max(500).optional(),
});
const serviceSchema = z.object({
  name: z.string().min(2).max(80), slug: z.string().max(100).optional(),
  categoryId: z.string().uuid().optional(), description: z.string().max(1000).optional(),
  sharingRules: z.string().max(2000).optional(),
});
const planSchema = z.object({
  serviceId: z.string().uuid(), name: z.string().min(2).max(100),
  description: z.string().max(1000).optional(),
  billingPeriod: z.enum(['monthly','quarterly','yearly','one_time']),
  durationDays: z.number().int().min(1).max(366),
  maxMemberSeats: z.number().int().min(1).max(20),
  sharingMethods: z.array(z.enum(['invitation','credentials','invite_link'])).min(1),
  originalPrice: z.number().int().positive().optional(),   // full subscription price (kobo); required to share under profit pricing
  region: z.string().trim().max(60).optional(),
  restrictions: z.string().max(2000).optional(),
});
const planUpdateSchema = planSchema.omit({ serviceId: true }).partial().extend({
  status: z.enum(['active','inactive']).optional(),
});
const reviewListingSchema = z.object({
  decision: z.enum(['approved','rejected','changes_requested','paused','resumed']),
  feedback: z.string().max(2000).optional(),
});
// Official Store listings use the same calculator as members: plan + profit %, nothing else priced.
const officialListingSchema = z.object({
  planId: z.string().uuid(), serviceId: z.string().uuid().optional(),     // service is taken from the plan
  profitPercent: z.number().min(0).max(100).optional(),
  title: z.string().trim().min(3).max(120).optional(), description: z.string().max(2000).optional(),
  sharingMethod: z.enum(['invitation','credentials','invite_link']),
  isFeatured: z.boolean().optional(), accessInstructions: z.string().max(2000).optional(),
  accessDetails: accessDetailsSchema.optional(),   // Password / Invite link listings: required, stored encrypted
}).strict();
const listingUpdateSchema = z.object({
  title: z.string().min(3).max(120).optional(), description: z.string().max(2000).optional(),
  planPrice: z.number().int().positive().optional(), originalPrice: z.number().int().positive().nullable().optional(),
  totalSeats: z.number().int().min(1).max(20).optional(),
  status: z.enum(['pending_review','active','paused','closed','archived']).optional(),
  isFeatured: z.boolean().optional(), feedback: z.string().max(2000).optional(),
  profitPercent: z.number().min(0).max(100).optional(),                          // profit-share (re-)pricing
  sharingMethod: z.enum(['invitation','credentials','invite_link']).optional(),  // only while no seats are held
});
const memberStatusSchema = z.object({
  action: z.enum(['suspend','reactivate']), reason: z.string().max(1000).optional(),
});

// Which address the app sees for YOU, and the TRUST_PROXY_HOPS value that would pick each address in the
// chain (audit M-9; design/DEPLOYMENT.md). Compare with your real public address.
router.get('/client-ip', (req, res) => {
  const chain = String(req.get('x-forwarded-for') || '').split(',').map((a) => a.trim()).filter(Boolean);
  res.set('Cache-Control', 'private, no-store');
  res.json({
    addressUsed: req.ip,
    trustProxyHops: req.app.get('trust proxy'),
    chain: [...chain.map((address, i) => ({ address, hopsToUseIt: chain.length - i })), { address: req.socket.remoteAddress, hopsToUseIt: 0 }],
  });
});
router.get('/dashboard', admin.dashboard);
router.get('/disputes', admin.listDisputes);
router.post('/disputes/:id/review', id, notOwn('dispute'), admin.reviewDispute);
router.post('/disputes/:id/decision', id, notOwn('dispute'), validate(decision), admin.decideDispute);
router.post('/disputes/:id/reopen', id, notOwn('dispute'), reason, admin.reopenDispute);
router.post('/refunds/:id/approve', id, notOwn('refund'), refunds.approve);
router.post('/refunds/:id/reject', id, notOwn('refund'), reason, refunds.reject);
router.post('/disputes/:id/request-evidence', id, notOwn('dispute'), validate(z.object({ message: z.string().trim().min(10).max(2000) })), access.requestEvidence);
router.post('/disputes/:id/messages', id, notOwn('dispute'), validate(z.object({ message: z.string().trim().min(1).max(4000) })), access.disputeMessage);
router.post('/incidents/:id/resolve', id, notOwn('incident'), validate(z.object({ resumeListing: z.boolean(), note: z.string().trim().min(10).max(2000) })), access.resolveIncident);
router.post('/memberships/:id/cancel-undelivered', id, notOwn('membership'), reason, access.cancelOverdueSeat);
router.post('/memberships/:id/message-sharer', id, notOwn('membership'), validate(z.object({ message: z.string().trim().min(5).max(1000) })), access.messageSharer);
router.post('/sharers/:id/strike', id, notOwn('account'), validate(z.object({ reason: z.string().trim().min(10).max(500), disputeId: z.string().uuid().optional() })), access.strike);
router.post('/funds/:id/hold', id, notOwn('fund'), reason, access.holdFund);
router.post('/funds/:id/unhold', id, notOwn('fund'), reason, access.unholdFund);
const heldResolution = validate(z.object({ action: z.enum(['credit_wallet', 'returned_externally']), note: z.string().trim().min(10).max(1000) }));
router.post('/held-payments/:id/resolve', id, notOwn('payment'), heldResolution, access.resolveHeldPayment);
router.post('/held-deposits/:id/resolve', id, notOwn('deposit'), heldResolution, access.resolveHeldDeposit);
router.post('/held-paystack-deposits/:id/resolve', id, notOwn('paystack_deposit'), heldResolution, access.resolveHeldPaystackDeposit);
// Contact form inbox: mark a message handled (or back to new).
router.post('/contact-messages/:id/status', id, notOwn('contact_message'),
  validate(z.object({ status: z.enum(['new', 'handled']) }).strict()),
  asyncHandler(async (req, res) => res.json(await contactService.setStatus(req.user.id, req.params.id, req.body.status))));
// Withdrawals, paid by hand (design/WITHDRAWALS.md v2.0 §8). Approve after paying, with the bank's
// transfer reference; reject with a listed reason; mark a paid one as failed once the bank returned it.
// A second click does nothing (the service only acts from the right status). Never your own withdrawal.
const withdrawalsSvc = require('../services/withdrawalService');
router.post('/withdrawals/:id/approve', id, notOwn('withdrawal'), validate(z.object({
  bankReference: z.string().trim().min(3).max(100),
  note: z.string().trim().max(1000).optional(),
}).strict()), asyncHandler(async (req, res) => res.json(await withdrawalsSvc.approve(req.user.id, req.params.id, req.body))));
router.post('/withdrawals/:id/reject', id, notOwn('withdrawal'), validate(z.object({
  reason: z.enum(withdrawalsSvc.REJECT_REASONS),
  note: z.string().trim().max(1000).optional(),
}).strict()), asyncHandler(async (req, res) => res.json(await withdrawalsSvc.reject(req.user.id, req.params.id, req.body))));
router.post('/withdrawals/:id/fail', id, notOwn('withdrawal'), validate(z.object({
  reason: z.string().trim().min(5).max(300),
  reversalReference: z.string().trim().min(3).max(100),
}).strict()), asyncHandler(async (req, res) => res.json(await withdrawalsSvc.markFailed(req.user.id, req.params.id, req.body))));
// CSV of every requested withdrawal (full account numbers) for a bank bulk upload. Audit-logged.
router.get('/withdrawals/export.csv', asyncHandler(async (req, res) => {
  const { csv } = await withdrawalsSvc.exportRequested(req.user.id);
  const day = new Date().toISOString().slice(0, 10);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="splitrush-withdrawals-${day}.csv"`,
    'Cache-Control': 'private, no-store' });
  res.send(csv);
}));
// Payout accounts whose bank name didn't match the member's name (design/SETTINGS.md S1).
// Payout account reviews (design/WITHDRAWALS.md §4D.5): approve, reject with a listed reason, or ask
// for more information. Admin role (router.use above), CSRF (app-wide), never your own account.
router.post('/payout-accounts/:id/review', id, notOwn('payout_account'), validate(z.object({
  decision: z.enum(['approve', 'reject', 'request_info']),
  reason: z.enum(require('../services/payoutAccountService').REJECT_REASONS).optional(),
  note: z.string().trim().max(1000).optional(),
}).strict().refine((b) => b.decision !== 'reject' || b.reason, { message: 'Choose a reason when rejecting', path: ['reason'] })),
asyncHandler(async (req, res) => res.json(await require('../services/payoutAccountService')
  .review(req.user.id, req.params.id, req.body.decision, { reason: req.body.reason, note: req.body.note }))));
router.get('/services', catalog.listServices);
router.post('/services', validate(serviceSchema), catalog.createService);
router.patch('/services/:id', id, validate(serviceSchema.partial().extend({ status: z.enum(['active','inactive']).optional() })), catalog.updateService);
router.delete('/services/:id', id, catalog.deleteService);
router.post('/services/:id/logo', id, singleUpload('file'), catalog.uploadServiceLogo);
router.post('/services/:id/review', id, validate(review), admin.reviewService);
router.post('/services/:id/suspend', id, reason, admin.suspendService);
router.get('/categories', catalog.listCategories);
router.post('/categories', validate(categorySchema), catalog.createCategory);
router.patch('/categories/:id', id, validate(categorySchema.partial().extend({ status: z.enum(['active','inactive']).optional() })), catalog.updateCategory);
router.delete('/categories/:id', id, catalog.deleteCategory);
router.post('/categories/:id/icon', id, singleUpload('file'), catalog.uploadCategoryIcon);
router.get('/plans', catalog.listPlans);
router.post('/plans', validate(planSchema), catalog.createPlan);
router.patch('/plans/:id', id, validate(planUpdateSchema), catalog.updatePlan);
router.delete('/plans/:id', id, catalog.deletePlan);
router.get('/listings', listings.listListings);
router.post('/official-listings', validate(officialListingSchema), listings.createOfficialListing);
router.patch('/listings/:id', id, notOwn('listing'), validate(listingUpdateSchema), listings.updateListing);
router.delete('/listings/:id', id, notOwn('listing'), listings.deleteListing);
router.get('/approvals', listings.listApprovals);
router.post('/listings/:id/review', id, notOwn('listing'), validate(reviewListingSchema), listings.reviewListing);
router.get('/listings/:id/evidence', id, listings.listEvidence);
router.get('/evidence/:evidenceId/file', validate(z.object({ evidenceId: z.string().uuid() }), 'params'), listings.downloadEvidence);
router.post('/memberships/:id/invitation-sent', id, notOwn('membership'), listings.markOfficialInvitationSent);
router.get('/members', accounts.listMembers);
router.patch('/members/:id/status', id, notOwn('account'), validate(memberStatusSchema), accounts.updateMemberStatus);
router.get('/orders', accounts.listOrders);
router.get('/transactions', accounts.listTransactions);
router.post('/sharers/:id/verify', id, notOwn('account'), validate(z.object({ status: z.enum(['pending', 'verified', 'rejected']), kycReference: z.string().optional(), payoutAccountReference: z.string().optional() })), admin.verifySharer);
router.post('/sharers/:id/tier', id, notOwn('account'), validate(z.object({ tier: z.enum(['new', 'established', 'restricted', 'suspended', 'banned']).nullable() })), admin.overrideTier);
router.patch('/settings', validate(z.record(z.string(), z.number())), admin.updateSettings);
module.exports = router;

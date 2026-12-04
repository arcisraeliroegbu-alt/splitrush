const router = require('express').Router();
const { z } = require('zod');
// Pages: a signed-out visitor is sent to the login screen (and back here afterwards), not shown JSON.
const authenticate = require('../middleware/requirePageLogin');
const validate = require('../middleware/validate');
const db = require('../config/database');
const C = require('../config/constants');
const { asyncHandler, AppError } = require('../utils/errors');
const listingPages = require('../controllers/memberListingPageController');
const { getSetting } = require('../config/settings');

const ACCESS_CSS = ['dashboard', 'share', 'access'];
// Withdrawal settings shown in the withdraw dialog (the server enforces them).
const withdrawSettings = asyncHandler(async (req, res, next) => {
  res.locals.pageData = { ...(res.locals.pageData || {}), minWithdrawal: await getSetting('min_payout'), payoutsEnabled: process.env.PAYOUTS_ENABLED === 'true' };
  next();
});

const idParam = validate(z.object({ id: z.string().uuid() }), 'params');
const page = (view, title, extra = {}) => (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.render(`pages/${view}`, { title, user: req.user, pageCss: ['dashboard'], ...extra, ...(res.locals.pageData || {}) });
};

// Sharer to-do counts for the Home banner (deliveries due, problems to fix, cases to answer, requests).
async function sharerTasks(userId) {
  const { rows: [t] } = await db.query(
    `SELECT (SELECT count(*)::int FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id
              WHERE m.sharer_id=$1 AND m.status='pending_invitation' AND s.sharing_method='invitation') AS deliveries,
            (SELECT count(*)::int FROM access_interruptions i JOIN memberships m ON m.id=i.membership_id
              WHERE m.sharer_id=$1 AND i.restored_at IS NULL AND i.joiner_choice IS DISTINCT FROM 'leave' AND m.status='active') AS problems,
            (SELECT count(*)::int FROM disputes d WHERE d.sharer_id=$1 AND d.status='awaiting_sharer') AS cases,
            (SELECT count(*)::int FROM join_requests jr JOIN subscriptions s ON s.id=jr.subscription_id
              WHERE s.owner_id=$1 AND jr.status='pending' AND jr.sharer_deadline > now()) AS requests`, [userId]);
  return t;
}

router.get('/', authenticate, asyncHandler(async (req, res) => {
  // Services that may be shared right now (same eligibility rule as the share flow), for the
  // "Recover part of your subscription bill" section.
  const [{ rows: shareableServices }, tasks] = await Promise.all([
    db.query(`SELECT name FROM services WHERE status='active' AND eligibility_status='approved' ORDER BY name`),
    sharerTasks(req.user.id),
  ]);
  res.set('Cache-Control', 'private, no-store');
  res.render('pages/dashboard', {
    title: 'SplitRush | Home',
    user: req.user,
    pageCss: ['dashboard'],
    shareableServices: shareableServices.map((service) => service.name),
    sharerTasks: tasks,
  });
}));

// Full wallet history; the records load client-side from the existing GET /api/wallet.
router.get('/transactions', authenticate, withdrawSettings, page('transactions', 'SplitRush | Transactions', { pageCss: ACCESS_CSS }));

router.get('/explore', authenticate, listingPages.catalog);
router.get('/subs', authenticate, listingPages.mySubs);
// One joined subscription: access details, status, problems, renewal (data from GET /api/memberships/:id).
router.get('/subs/:id', authenticate, idParam, asyncHandler(async (req, res, next) => {
  const { rows: [m] } = await db.query('SELECT 1 FROM memberships WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
  if (!m) throw new AppError(404, 'Subscription not found');
  res.locals.pageData = { membershipId: req.params.id };
  next();
}), page('subscription-access', 'SplitRush | My subscription', { pageCss: ACCESS_CSS }));
// A SplitRush case, for its joiner, its sharer, or an admin (data from GET /api/disputes/:id).
router.get('/cases/:id', authenticate, idParam, asyncHandler(async (req, res, next) => {
  const { rows: [d] } = await db.query('SELECT joiner_id, sharer_id FROM disputes WHERE id=$1', [req.params.id]);
  if (!d || (req.user.role !== 'admin' && ![d.joiner_id, d.sharer_id].includes(req.user.id))) throw new AppError(404, 'Case not found');
  let viewerRole = 'admin';
  if (d.joiner_id === req.user.id) viewerRole = 'joiner';
  else if (d.sharer_id === req.user.id) viewerRole = 'sharer';
  res.locals.pageData = { disputeId: req.params.id, viewerRole, openStatuses: C.OPEN_DISPUTE };
  next();
}), page('case', 'SplitRush | Case', { pageCss: ACCESS_CSS }));
// Sharer earnings: on hold, frozen, available, paid out, deductions, debts and withdrawals.
router.get('/earnings', authenticate, withdrawSettings, page('earnings', 'SplitRush | Earnings', { pageCss: ACCESS_CSS }));
// Admin accounts sell through the Official Store, not the member share flow.
router.get('/share', authenticate, (req, res, next) => (req.user.role === 'admin' ? res.redirect('/admin/listings') : next()), listingPages.share);
router.get('/listings', authenticate, listingPages.mine);

module.exports = router;

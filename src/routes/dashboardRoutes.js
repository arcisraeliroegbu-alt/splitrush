const router = require('express').Router();
const { z } = require('zod');
// Pages: a signed-out visitor is sent to the login screen (and back here afterwards), not shown JSON.
const authenticate = require('../middleware/requirePageLogin');
const validate = require('../middleware/validate');
const db = require('../config/database');
const C = require('../config/constants');
const { asyncHandler, AppError } = require('../utils/errors');
const listingPages = require('../controllers/memberListingPageController');
const { isSafeReturnPath } = require('../utils/returnPath');
const { homeGreeting } = require('../utils/greeting');

const ACCESS_CSS = ['dashboard', 'share', 'access'];
const WITHDRAW_CSS = [...ACCESS_CSS, 'settings', 'withdraw'];     // + the Withdraw window (settings dialogs)
// The Withdraw window's markup needs the PIN length; everything else it shows comes from
// GET /api/wallet/withdraw/status when it opens (the server enforces every rule).
const withdrawSettings = (req, res, next) => {
  res.locals.pageData = { ...(res.locals.pageData || {}), pinLength: C.WITHDRAWAL_PIN_LENGTH };
  next();
};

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
    greeting: homeGreeting(req.user),
  });
}));

// The old after-sign-up wallet setup page is gone: the wallet account (and the phone number Paystack
// needs) is set up the first time a member adds money. Old links go on to where they were heading.
const JOIN_RETURN = /^\/subscriptions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\?join=1$/i;
router.get('/wallet-setup', authenticate, (req, res) => {
  const requested = String(req.query.next || '');
  res.redirect(isSafeReturnPath(requested) || JOIN_RETURN.test(requested) ? requested : '/home');
});

// Verify your email (owner decision, 2026-12-06): a password sign-up enters the 6-digit code emailed to
// them before using SplitRush; every other signed-in page redirects here until then. `next` is only a
// SplitRush page (or a listing being joined), never taken as-is from elsewhere.
router.get('/verify-email', authenticate, asyncHandler(async (req, res) => {
  const requested = String(req.query.next || '');
  const next = isSafeReturnPath(requested) || JOIN_RETURN.test(requested) ? requested : '/home';
  if (req.user.email_verified) return res.redirect(next);
  const status = await require('../services/emailVerificationService').status(req.user.id);
  res.set('Cache-Control', 'private, no-store');
  return res.render('pages/verify-email', {
    title: 'SplitRush | Verify your email', user: req.user, next, status, noindex: true, pageCss: ['dashboard', 'share', 'settings'], pageJs: ['verify-email'],
  });
}));

// Admin sign-in code (audit M-8): every other signed-in page sends an admin here until it's entered.
router.get('/admin-code', authenticate, asyncHandler(async (req, res) => {
  const requested = String(req.query.next || '');
  const next = isSafeReturnPath(requested) ? requested : '/admin/dashboard';
  if (!req.adminCodePending) return res.redirect(req.user.role === 'admin' ? next : '/home');
  const status = await require('../services/adminSessionService').status(req.user);
  res.set('Cache-Control', 'private, no-store');
  return res.render('pages/admin-code', {
    title: 'SplitRush | Admin sign-in code', user: req.user, next, status, noindex: true, pageCss: ['dashboard', 'share', 'settings'], pageJs: ['verify-email'],
  });
}));

// Report a Problem (design/FOOTER.md §17, owner decision: no new report system). Access problems use
// the existing per-subscription report/case flow, so this page lists the signed-in user's OWN joined
// subscriptions that can still be reported (live, or ended within the case window); payment,
// withdrawal and account issues go to the contact form. noindex.
router.get('/report-problem', authenticate, asyncHandler(async (req, res) => {
  const { rows: subs } = await db.query(
    `SELECT m.id, m.status, m.end_date, sv.name AS service_name, COALESCE(pl.name, s.title) AS plan_name
       FROM memberships m
       JOIN subscriptions s ON s.id = m.subscription_id
       JOIN services sv ON sv.id = s.service_id
       LEFT JOIN subscription_plans pl ON pl.id = s.plan_id
      WHERE m.user_id = $1
        AND (m.status = ANY($2) OR (m.status = 'expired' AND m.end_date + make_interval(secs => $3) > now()))
      ORDER BY m.created_at DESC
      LIMIT 50`,
    [req.user.id, C.LIVE_MEMBERSHIP, C.FINAL_WINDOW_MS / 1000]);
  res.set('Cache-Control', 'private, no-store');
  res.render('pages/report-problem', {
    title: 'SplitRush | Report a problem',
    user: req.user,
    pageCss: ['dashboard', 'info'],
    noindex: true,
    subs,
    fixHours: Math.round(C.FIX_WINDOW_MS / C.HOUR),
    windowHours: Math.round(C.FINAL_WINDOW_MS / C.HOUR),
  });
}));

// Settings (design/SETTINGS.md): profile, email, payout account, notifications, security.
router.get('/settings', authenticate, require('../controllers/settingsController').page);
router.get('/settings/:section', authenticate, require('../controllers/settingsController').page);

// Full wallet history; the records load client-side from the existing GET /api/wallet.
router.get('/transactions', authenticate, withdrawSettings, page('transactions', 'SplitRush | Transactions', { pageCss: WITHDRAW_CSS }));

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
router.get('/earnings', authenticate, withdrawSettings, page('earnings', 'SplitRush | Earnings', { pageCss: WITHDRAW_CSS }));
// Every withdrawal with its status and, once paid, the bank reference (data from GET /api/wallet/withdrawals).
router.get('/withdrawals', authenticate, page('withdrawals', 'SplitRush | My withdrawals', { pageCss: WITHDRAW_CSS }));
// Admin accounts sell through the Official Store, not the member share flow.
router.get('/share', authenticate, (req, res, next) => (req.user.role === 'admin' ? res.redirect('/admin/listings') : next()), listingPages.share);
router.get('/listings', authenticate, listingPages.mine);

module.exports = router;

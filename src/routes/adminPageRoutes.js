const router = require('express').Router();
const authenticate = require('../middleware/authenticate').allowUnverified;   // requireAdminPage redirects unverified admins itself
const pages = require('../controllers/adminPageController');
const oversight = require('../controllers/adminOversightPageController');
const { loginUrlFor, verifyUrlFor, adminCodeUrlFor } = require('../utils/returnPath');

function requireAdminPage(req, res, next) {
  authenticate(req, res, (error) => {
    if (error) {
      if (error.status === 401) return res.redirect(loginUrlFor(req.originalUrl));
      return next(error);
    }
    if (!req.user.email_verified) return res.redirect(verifyUrlFor(req.originalUrl));
    if (req.user.role !== 'admin') return res.redirect('/home');
    if (req.adminCodePending) return res.redirect(adminCodeUrlFor(req.originalUrl));   // audit M-8
    next();
  });
}

router.use(requireAdminPage);
router.get('/', (req, res) => res.redirect('/admin/dashboard'));
router.get('/dashboard', pages.dashboard);
router.get('/services', pages.services);
router.get('/categories', pages.categories);
router.get('/plans', pages.plans);
router.get('/listings', pages.listings);
router.get('/approvals', pages.approvals);
router.get('/members', pages.members);
router.get('/orders', pages.orders);
router.get('/transactions', pages.transactions);
router.get('/access', oversight.access);
router.get('/cases', oversight.cases);
router.get('/cases/:id', oversight.caseDetail);
router.get('/money', oversight.money);
router.get('/payout-reviews', oversight.payoutReviews);
router.get('/withdrawals', oversight.withdrawals);
router.get('/settings', pages.settings);
router.get('/messages', pages.messages);

module.exports = router;

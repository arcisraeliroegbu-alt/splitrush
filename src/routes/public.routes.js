const router = require('express').Router();
const publicController = require('../controllers/public.controller');
const authController = require('../controllers/authController');
const optionalAuthenticate = require('../middleware/optionalAuthenticate');
const infoPages = require('../controllers/infoPageController');

router.get('/', optionalAuthenticate, publicController.landing);
router.get('/verify-email', authController.verifyEmail);
// Email change link (sent to the NEW address from Settings). Works signed in or out.
router.get('/verify-email-change', require('../controllers/settingsController').verifyEmailChange);
// Information and legal pages (design/FOOTER.md). Public; signed-in state only changes nav/footer links.
// Legal text was reviewed by the owner (13 December 2026, site.legalLastUpdated). After any reviewed change,
// update legalLastUpdated and bump TERMS_VERSION in src/config/constants.js.
['how-it-works', 'about', 'faqs', 'contact', 'help', 'terms', 'privacy', 'refund-policy'].forEach((route) => {
  router.get(`/${route}`, optionalAuthenticate, infoPages.page(route));
});
// Help Centre categories (/help/getting-started, …); unknown ones are a 404.
router.get('/help/:category', optionalAuthenticate, infoPages.helpCategory);
router.get('/reset-password', (req, res) => {
  const token = typeof req.query.token === 'string' && /^[a-f0-9]{64}$/i.test(req.query.token)
    ? req.query.token
    : '';
  res.set({ 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'private, no-store' });
  res.render('pages/reset-password', { title: 'Reset your password | SplitRush', resetToken: token });
});
router.get('/subscriptions/:id', optionalAuthenticate, publicController.detail);   // redirects into the details window

module.exports = router;


const router = require('express').Router();
const publicController = require('../controllers/public.controller');
const authController = require('../controllers/authController');
const optionalAuthenticate = require('../middleware/optionalAuthenticate');

router.get('/', optionalAuthenticate, publicController.landing);
router.get('/verify-email', authController.verifyEmail);
router.get('/terms', (req, res) => res.render('pages/legal', {
  title: 'Terms of Service | SplitRush',
  heading: 'Terms of Service',
  paragraphs: [
    'These placeholder terms describe the basic conditions for using SplitRush. Replace this section with the reviewed terms before launch.',
    'By using SplitRush, you agree to provide accurate account information and to use subscription sharing features only where permitted by the relevant service provider.',
  ],
}));
router.get('/privacy', (req, res) => res.render('pages/legal', {
  title: 'Privacy Policy | SplitRush',
  heading: 'Privacy Policy',
  paragraphs: [
    'This placeholder privacy notice explains that SplitRush processes account and transaction information to provide the service. Replace it with a reviewed privacy policy before launch.',
    'Contact support to ask about your personal information, account, or privacy rights.',
  ],
}));
router.get('/reset-password', (req, res) => {
  const token = typeof req.query.token === 'string' && /^[a-f0-9]{64}$/i.test(req.query.token)
    ? req.query.token
    : '';
  res.set({ 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'private, no-store' });
  res.render('pages/reset-password', { title: 'Reset your password | SplitRush', resetToken: token });
});
router.get('/subscriptions/:id', publicController.detail);

module.exports = router;


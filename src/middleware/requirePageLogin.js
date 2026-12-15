// For PAGE routes (not /api): same checks as `authenticate`, but a signed-out visitor (no cookie,
// expired or revoked session) is sent to the login screen instead of getting a JSON 401. The page
// they wanted is passed as `next`, so they come back to it after logging in.
// A signed-in member whose email isn't verified yet is sent to /home/verify-email (and back afterwards).
const authenticate = require('./authenticate').allowUnverified;   // unverified members are redirected below
const { loginUrlFor, verifyUrlFor, adminCodeUrlFor } = require('../utils/returnPath');

module.exports = (req, res, next) => authenticate(req, res, (error) => {
  if (error && error.status === 401) {
    res.set('Cache-Control', 'private, no-store');
    return res.redirect(loginUrlFor(req.originalUrl));
  }
  if (!error && req.user && !req.user.email_verified && !req.originalUrl.startsWith('/home/verify-email')) {
    res.set('Cache-Control', 'private, no-store');
    return res.redirect(verifyUrlFor(req.originalUrl));
  }
  // Admins enter their emailed code first (audit M-8). Unverified ones verify their email before that.
  if (!error && req.adminCodePending && req.user.email_verified && !req.originalUrl.startsWith('/home/admin-code')) {
    res.set('Cache-Control', 'private, no-store');
    return res.redirect(adminCodeUrlFor(req.originalUrl));
  }
  return next(error);
});

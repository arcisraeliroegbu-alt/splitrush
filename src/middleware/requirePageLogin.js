// For PAGE routes (not /api): same checks as `authenticate`, but a signed-out visitor (no cookie,
// expired or revoked session) is sent to the login screen instead of getting a JSON 401. The page
// they wanted is passed as `next`, so they come back to it after logging in.
const authenticate = require('./authenticate');
const { loginUrlFor } = require('../utils/returnPath');

module.exports = (req, res, next) => authenticate(req, res, (error) => {
  if (error && error.status === 401) {
    res.set('Cache-Control', 'private, no-store');
    return res.redirect(loginUrlFor(req.originalUrl));
  }
  return next(error);
});

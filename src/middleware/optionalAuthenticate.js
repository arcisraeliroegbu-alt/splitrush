// Like `authenticate`, but never blocks: a valid session sets req.user, anything else continues
// as a signed-out visitor. Reuses authenticate so session rules live in one place.
const authenticate = require('./authenticate').allowUnverified;   // public pages

module.exports = (req, res, next) => {
  if (!req.cookies || !req.cookies.token) return next();
  return authenticate(req, res, () => next());
};

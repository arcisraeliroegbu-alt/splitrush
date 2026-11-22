// Double-submit-cookie CSRF protection for cookie-authenticated, state-changing requests.
// The client reads the `csrf_token` cookie and echoes it in the `X-CSRF-Token` header.
const crypto = require('crypto');
const { AppError } = require('../utils/errors');

module.exports = (req, res, next) => {
  let token = req.cookies.csrf_token;
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    // Readable by JS on purpose (httpOnly:false); SameSite=strict stops cross-site sends.
    res.cookie('csrf_token', token, { httpOnly: false, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' });
    req.cookies.csrf_token = token;
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const header = req.get('x-csrf-token') || '';
  const a = Buffer.from(header), b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return next(new AppError(403, 'Invalid CSRF token'));
  next();
};

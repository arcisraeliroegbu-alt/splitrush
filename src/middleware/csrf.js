// Double-submit-cookie CSRF protection for cookie-authenticated, state-changing requests.
// The client reads the `csrf_token` cookie and echoes it in the `X-CSRF-Token` header.
const crypto = require('crypto');
const { AppError } = require('../utils/errors');

function issueToken(res) {
  const token = crypto.randomBytes(24).toString('hex');
  res.cookie('csrf_token', token, { httpOnly: false, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' });
  return token;
}

function csrf(req, res, next) {
  const refresh = req.method === 'GET' && req.path === '/api/auth/csrf' && req.query.refresh === '1';
  let token = req.cookies.csrf_token;
  if (!token || refresh) {
    token = issueToken(res);
    req.cookies.csrf_token = token;
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const header = req.get('x-csrf-token') || '';
  const a = Buffer.from(header), b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return next(new AppError(403, 'Invalid CSRF token'));
  next();
}

module.exports = csrf;

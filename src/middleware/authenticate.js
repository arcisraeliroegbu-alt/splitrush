// Verifies the signed HTTP-only session cookie and loads the user from the database on every request.
// Members who signed up with a password must verify their email (6-digit code) before using SplitRush:
// until then every /api route except /api/auth/* answers 403 EMAIL_NOT_VERIFIED (pages are redirected
// to /home/verify-email by requirePageLogin). Google sign-ups are verified by Google.
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');

const VERIFY_EXEMPT_API = /^\/api\/auth\//;

module.exports = asyncHandler(async (req, res, next) => {
  const token = req.cookies && req.cookies.token;
  if (!token) throw new AppError(401, 'Authentication required');
  let payload;
  try {
    // Pin the algorithm so a forged "alg: none" token is rejected.
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch { throw new AppError(401, 'Invalid or expired session'); }
  // Re-read the user so suspended/banned accounts lose access immediately.
  const { rows: [user] } = await db.query(
    `SELECT id, email, full_name, first_name, last_name, profile_picture_url,
            role, email_verified, account_status, token_version
       FROM users WHERE id = $1`,
    [payload.sub],
  );
  if (!user || user.account_status !== 'active') throw new AppError(403, 'Account is not active');
  if (payload.tokenVersion !== user.token_version) throw new AppError(401, 'Invalid or expired session');
  req.user = user;
  const url = req.originalUrl || '';
  if (!user.email_verified && url.startsWith('/api/') && !VERIFY_EXEMPT_API.test(url)) {
    throw new AppError(403, 'Please verify your email address first.', 'EMAIL_NOT_VERIFIED');
  }
  next();
});

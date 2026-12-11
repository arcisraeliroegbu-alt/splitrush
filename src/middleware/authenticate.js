// Verifies the signed HTTP-only session cookie and loads the user from the database on every request.
// Members who signed up with a password must verify their email (6-digit code) before using SplitRush.
// `authenticate` refuses unverified members by DEFAULT (403 EMAIL_NOT_VERIFIED). The few places they may
// reach use `authenticate.allowUnverified` instead: /api/auth routes, public pages (optionalAuthenticate)
// and the page guards, which redirect to /home/verify-email themselves. Never decide this from the URL
// text: Express matches paths without regard to case, so /API/wallet would slip past such a check.
// Google sign-ups are verified by Google.
// Each session cookie carries its own id (`sid`); logout records it in revoked_sessions (migration 022)
// and it is refused from then on (security audit M1). token_version still ends every session at once.
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const build = ({ allowUnverified }) => asyncHandler(async (req, res, next) => {
  const token = req.cookies && req.cookies.token;
  if (!token) throw new AppError(401, 'Authentication required');
  let payload;
  try {
    // Pin the algorithm so a forged "alg: none" token is rejected.
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch { throw new AppError(401, 'Invalid or expired session'); }
  if (!UUID.test(String(payload.sub)) || (payload.sid !== undefined && !UUID.test(String(payload.sid)))) {
    throw new AppError(401, 'Invalid or expired session');
  }
  // Re-read the user so suspended/banned accounts lose access immediately, and check the session wasn't
  // signed out.
  const { rows: [user] } = await db.query(
    `SELECT id, email, full_name, first_name, last_name, profile_picture_url,
            role, email_verified, account_status, token_version,
            ($2::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM revoked_sessions r WHERE r.sid = $2::uuid)) AS session_revoked
       FROM users WHERE id = $1`,
    [payload.sub, payload.sid || null],
  );
  if (!user || user.account_status !== 'active') throw new AppError(403, 'Account is not active');
  if (payload.tokenVersion !== user.token_version || user.session_revoked) throw new AppError(401, 'Invalid or expired session');
  delete user.session_revoked;
  req.user = user;
  if (!user.email_verified && !allowUnverified) {
    throw new AppError(403, 'Please verify your email address first.', 'EMAIL_NOT_VERIFIED');
  }
  next();
});

module.exports = build({ allowUnverified: false });
module.exports.allowUnverified = build({ allowUnverified: true });

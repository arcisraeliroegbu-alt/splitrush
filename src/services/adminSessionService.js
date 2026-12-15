// The admin second step (security audit M-8; owner decision, 2026-12-15). After signing in with a password
// or Google, an admin enters a 6-digit code emailed to their address before anything but /api/auth and the
// public pages works (middleware/authenticate, middleware/requirePageLogin, adminPageRoutes).
//   - Codes are the "Confirm it's you" ones (reauthService, purpose admin_login): hashed, 10 minutes, 5 tries,
//     60 seconds apart, 6 an hour.
//   - The step belongs to ONE session (the sid inside its cookie, admin_sessions) and lasts as long as that
//     cookie. Signing out, or anything that ends or re-issues the session, means a new code.
const db = require('../config/database');
const C = require('../config/constants');
const reauth = require('./reauthService');
const { audit } = require('../utils/audit');
const { AppError } = require('../utils/errors');

const PURPOSE = 'admin_login';

function assertAdmin(user) {
  if (user.role !== 'admin') throw new AppError(403, 'You do not have permission for this action');
}

// What the code page shows: the masked address and whether a code is still live.
async function status(user) {
  const { rows: [last] } = await db.query(
    `SELECT expires_at > now() AND used_at IS NULL AS live,
            GREATEST(0, ceil(extract(epoch FROM (created_at + make_interval(secs => $2)) - now())))::int AS wait
       FROM reauth_codes WHERE user_id=$1 AND purpose='admin_login' ORDER BY created_at DESC LIMIT 1`, [user.id, C.REAUTH_CODE_GAP_MS / 1000]);
  return { email: reauth.maskEmail(user.email), codeSent: Boolean(last && last.live), resendAfterSeconds: last ? last.wait : 0 };
}

async function sendCode(user) {
  assertAdmin(user);
  return reauth.sendCode(user.id, PURPOSE);
}

// session: { sid, exp } from the signed cookie (middleware/authenticate).
async function verify(user, session, code) {
  assertAdmin(user);
  if (!session || !session.sid || !session.exp) throw new AppError(401, 'Please sign in again.');
  if (!(await reauth.checkCode(user.id, PURPOSE, code))) {
    throw new AppError(403, 'That code isn\'t right. Check it and try again.', 'WRONG_CODE');
  }
  await db.withTransaction(async (c) => {
    await c.query(
      `INSERT INTO admin_sessions(sid, user_id, expires_at) VALUES ($1,$2,to_timestamp($3)) ON CONFLICT (sid) DO NOTHING`,
      [session.sid, user.id, session.exp]);
    await c.query('DELETE FROM admin_sessions WHERE expires_at < now()');
    await audit(c, { userId: user.id, action: 'auth.admin_code_accepted', entityType: 'user', entityId: user.id });
  });
  return { verified: true };
}

module.exports = { status, sendCode, verify };

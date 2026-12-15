// "Confirm it's you" (design/WITHDRAWALS.md Part 4C). Proof that the signed-in person is the account
// owner, needed for: adding/changing a payout account, changing the legal name, and (once the PIN
// exists) setting or resetting a withdrawal PIN.
//   - Method chosen by the SERVER: the SplitRush password if the account has one, otherwise a 6-digit
//     code emailed to the account's address (Google-only accounts). Adding or changing a payout account
//     ALWAYS uses an emailed code (design/WITHDRAWALS.md v2.0 §5, owner decision); a PIN reset on a
//     password account needs the password AND a code.
//   - At least 60 seconds between codes (any purpose), on top of the hourly limit.
//   - Codes: crypto.randomInt, stored as a hash, 10 minutes, single use, 5 wrong tries, 3 sent per hour,
//     bound to the user AND the purpose.
//   - Grant: a random token in an HttpOnly, SameSite=Strict cookie (`reauth`), stored only as a hash,
//     bound to the user, the purpose and the session generation (token_version), 10 minutes, single use,
//     deleted after use and on logout. A payout_account grant may also cover ONE pin_set inside the same
//     10 minutes. The browser can't create or fake a grant.
const crypto = require('crypto');
const bcrypt = require('../utils/passwordHash');   // bcrypt on worker threads (audit H4)
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { WRONG_PASSWORD } = require('../utils/confirmPassword');
const devCodes = require('../utils/devCodes');

const PURPOSES = ['payout_account', 'legal_name', 'pin_set', 'pin_reset', 'admin_login'];   // admin_login: adminSessionService only
const COOKIE = 'reauth';
const MAX_CODE_ATTEMPTS = 5;
const MAX_CODES_PER_HOUR = 3;
const MAX_ADMIN_CODES_PER_HOUR = 6;         // counted apart, so signing in never uses up a member's other codes
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const codeHash = (userId, purpose, code) => sha256(`${userId}:${purpose}:${code}`);

function assertPurpose(purpose) {
  if (!PURPOSES.includes(purpose)) throw new AppError(422, 'Unknown confirmation purpose', 'BAD_PURPOSE');
}

const CODE_ONLY = ['payout_account', 'admin_login'];
async function methodFor(userId, purpose = null, q = db) {
  if (CODE_ONLY.includes(purpose)) return 'email_code';
  const { rows: [u] } = await q.query('SELECT password_hash IS NOT NULL AS has_password FROM users WHERE id=$1', [userId]);
  return u && u.has_password ? 'password' : 'email_code';
}
const maskEmail = (email) => { const [l, d] = String(email).split('@'); return `${l.slice(0, 1)}***@${d}`; };

// Sends a code to the account's email (Google-only accounts). 3 per hour per user, across purposes.
async function sendCode(userId, purpose, emailService = require('./emailService')) {
  assertPurpose(purpose);
  // Password accounts get codes only where a code is required: payout accounts, and a PIN reset
  // (password AND code, §4A.4).
  if (await methodFor(userId, purpose) !== 'email_code' && purpose !== 'pin_reset') {
    throw new AppError(409, 'Enter your password to confirm it\'s you.', 'USE_PASSWORD');
  }
  if (!emailService.isConfigured() && !devCodes.enabled()) throw new AppError(503, 'We can\'t send codes right now. Please try again later.', 'EMAIL_UNAVAILABLE');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const user = await db.withTransaction(async (c) => {
    const { rows: [u] } = await c.query('SELECT id, email, first_name, full_name FROM users WHERE id=$1 FOR UPDATE', [userId]);
    const { rows: [recent] } = await c.query(
      `SELECT count(*)::int n FROM reauth_codes WHERE user_id=$1 AND created_at > now() - interval '1 hour'
          AND (purpose='admin_login') = ($2::text='admin_login')`, [userId, purpose]);
    if (recent.n >= (purpose === 'admin_login' ? MAX_ADMIN_CODES_PER_HOUR : MAX_CODES_PER_HOUR)) throw new AppError(429, 'Too many codes requested. Please wait a while and try again.', 'RATE_LIMITED');
    const { rows: [last] } = await c.query(
      `SELECT 1 FROM reauth_codes WHERE user_id=$1 AND created_at > now() - make_interval(secs => $2)
          AND (purpose='admin_login') = ($3::text='admin_login') LIMIT 1`, [userId, C.REAUTH_CODE_GAP_MS / 1000, purpose]);
    if (last) throw new AppError(429, 'Please wait a minute before asking for a new code.', 'CODE_TOO_SOON');
    await c.query('UPDATE reauth_codes SET used_at = now() WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL', [userId, purpose]);
    await c.query(
      `INSERT INTO reauth_codes(user_id, purpose, code_hash, expires_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4))`,
      [userId, purpose, codeHash(userId, purpose, code), C.REAUTH_CODE_MS / 1000]);
    return u;
  });
  const name = user.first_name || String(user.full_name || '').split(/\s+/)[0] || 'there';
  try {
    if (!emailService.isConfigured()) throw new Error('email not configured');
    await emailService.sendConfirmationCode(user.email, name, code);
  } catch (error) {
    if (devCodes.enabled()) {                 // local development only: keep the code, show it in the terminal
      devCodes.show(`"Confirm it's you" (${purpose})`, user.email, code);
      return { method: 'email_code', email: maskEmail(user.email), resendAfterSeconds: C.REAUTH_CODE_GAP_MS / 1000, devShown: true,
        message: `We couldn't email ${maskEmail(user.email)}, so (development only) the code is in the server terminal. It expires in 10 minutes.` };
    }
    await db.query('UPDATE reauth_codes SET used_at = now() WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL', [userId, purpose]);
    console.error('Confirmation code delivery failed:', error.message);
    throw new AppError(503, 'We couldn\'t send the code. Please try again later.', 'EMAIL_SEND_FAILED');
  }
  return { method: 'email_code', email: maskEmail(user.email), resendAfterSeconds: C.REAUTH_CODE_GAP_MS / 1000,
    message: `We sent a 6-digit code to ${maskEmail(user.email)}. It expires in 10 minutes.` };
}

async function checkCode(userId, purpose, code) {
  return db.withTransaction(async (c) => {
    const { rows: [row] } = await c.query(
      `SELECT * FROM reauth_codes WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [userId, purpose]);
    if (!row || new Date(row.expires_at) <= new Date() || row.attempts >= MAX_CODE_ATTEMPTS) {
      throw new AppError(403, 'This code has expired. Request a new one.', 'CODE_EXPIRED');
    }
    const ok = /^\d{6}$/.test(String(code || '')) && crypto.timingSafeEqual(
      Buffer.from(codeHash(userId, purpose, code)), Buffer.from(row.code_hash));
    if (!ok) {
      const { rows: [after] } = await c.query('UPDATE reauth_codes SET attempts = attempts + 1 WHERE id=$1 RETURNING attempts', [row.id]);
      if (after.attempts >= MAX_CODE_ATTEMPTS) await c.query('UPDATE reauth_codes SET used_at = now() WHERE id=$1', [row.id]);
      return false;   // the attempt count must commit, so this is a return, not a throw
    }
    await c.query('UPDATE reauth_codes SET used_at = now() WHERE id=$1', [row.id]);
    return true;
  });
}

// Checks the password or code and issues a grant. Returns the raw grant token for the cookie.
async function confirm(userId, purpose, { password, code }) {
  assertPurpose(purpose);
  const { rows: [u] } = await db.query('SELECT password_hash, token_version FROM users WHERE id=$1', [userId]);
  if (u.password_hash && !CODE_ONLY.includes(purpose)) {
    const ok = typeof password === 'string' && password.length > 0 && await bcrypt.compare(password, u.password_hash);
    if (!ok) throw new AppError(403, WRONG_PASSWORD, 'WRONG_PASSWORD');
    if (purpose === 'pin_reset' && !(await checkCode(userId, purpose, code))) {
      throw new AppError(403, 'That code isn\'t right. Check it and try again.', 'WRONG_CODE');
    }
  } else {
    if (!(await checkCode(userId, purpose, code))) throw new AppError(403, 'That code isn\'t right. Check it and try again.', 'WRONG_CODE');
  }
  const token = crypto.randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO reauth_grants(token_hash, user_id, purpose, token_version, expires_at)
     VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5))`,
    [sha256(token), userId, purpose, u.token_version, C.REAUTH_GRANT_MS / 1000]);
  return token;
}

// Consumes a grant inside the caller's transaction. A payout_account grant also covers one pin_set
// within its own 10 minutes. Throws CONFIRM_REQUIRED if there's no valid grant.
async function consume(c, userId, purpose, token) {
  assertPurpose(purpose);
  const fail = () => new AppError(403, 'Please confirm it\'s you first.', 'CONFIRM_REQUIRED');
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw fail();
  const { rows: [g] } = await c.query(
    `SELECT g.*, g.expires_at > now() AS live, u.token_version AS current_version
       FROM reauth_grants g JOIN users u ON u.id = g.user_id
      WHERE g.token_hash=$1 FOR UPDATE OF g`, [sha256(token)]);
  if (!g || g.user_id !== userId || !g.live || g.token_version !== g.current_version) throw fail();
  if (g.purpose === purpose && !g.used_at) {
    await c.query('UPDATE reauth_grants SET used_at = now() WHERE token_hash=$1', [g.token_hash]);
    return { purpose };
  }
  if (purpose === 'pin_set' && g.purpose === 'payout_account' && !g.pin_set_used_at) {
    await c.query('UPDATE reauth_grants SET pin_set_used_at = now() WHERE token_hash=$1', [g.token_hash]);
    return { purpose, coveredBy: 'payout_account' };
  }
  throw fail();
}

// Checks a grant WITHOUT using it (e.g. before asking Paystack for a recipient); consume() later uses it.
async function peek(userId, purpose, token) {
  assertPurpose(purpose);
  const fail = () => new AppError(403, 'Please confirm it\'s you first.', 'CONFIRM_REQUIRED');
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw fail();
  const { rows: [g] } = await db.query(
    `SELECT g.*, g.expires_at > now() AS live, u.token_version AS current_version
       FROM reauth_grants g JOIN users u ON u.id = g.user_id WHERE g.token_hash=$1`, [sha256(token)]);
  if (!g || g.user_id !== userId || !g.live || g.token_version !== g.current_version) throw fail();
  const usable = (g.purpose === purpose && !g.used_at)
    || (purpose === 'pin_set' && g.purpose === 'payout_account' && !g.pin_set_used_at);
  if (!usable) throw fail();
}

// Grant cookie. SameSite=Strict works: every use is a same-site fetch from our own pages.
function setCookie(res, token) {
  res.cookie(COOKIE, token, { httpOnly: true, secure: true, sameSite: 'strict', path: '/api', maxAge: C.REAUTH_GRANT_MS });
}
function clearCookie(res) {
  res.clearCookie(COOKIE, { httpOnly: true, secure: true, sameSite: 'strict', path: '/api' });
}
// Logout: the grant in this browser's cookie stops working too.
async function revokeFromCookie(token) {
  if (typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)) {
    await db.query('DELETE FROM reauth_grants WHERE token_hash=$1', [sha256(token)]);
  }
}

module.exports = { PURPOSES, COOKIE, methodFor, maskEmail, sendCode, checkCode, confirm, consume, peek, setCookie, clearCookie, revokeFromCookie };

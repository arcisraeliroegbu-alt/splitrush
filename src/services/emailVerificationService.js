// Email verification by a 6-digit code (owner decision, 2026-12-06). A password sign-up gets a code at
// its address and must enter it before using SplitRush (the gate is in middleware/authenticate and
// middleware/requirePageLogin). Google sign-ups are verified by Google and never need a code.
//   - Codes: crypto.randomInt, stored only as a hash (bound to the user and the address), 10 minutes,
//     single use, 5 wrong tries; a new code cancels the previous one.
//   - Sending: at least 60 seconds apart and 3 an hour per user (also limited per route).
//   - Verifying marks users.email_verified and sends the welcome email.
const crypto = require('crypto');
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { audit } = require('../utils/audit');
const devCodes = require('../utils/devCodes');

const CODE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_PER_HOUR = 3;
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const codeHash = (userId, email, code) => sha256(`email_verify:${userId}:${String(email).toLowerCase()}:${code}`);
const maskEmail = (email) => { const [l, d] = String(email).split('@'); return `${l.slice(0, 1)}***@${d}`; };
const firstName = (u) => u.first_name || String(u.full_name || '').split(/\s+/)[0] || 'there';

// What the "Verify your email" page needs: the masked address and whether a code is still live.
async function status(userId) {
  const { rows: [u] } = await db.query('SELECT email, email_verified FROM users WHERE id=$1', [userId]);
  const { rows: [last] } = await db.query(
    `SELECT created_at, expires_at > now() AND used_at IS NULL AS live,
            GREATEST(0, ceil(extract(epoch FROM (created_at + make_interval(secs => $2)) - now())))::int AS wait
       FROM email_verification_codes WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [userId, C.REAUTH_CODE_GAP_MS / 1000]);
  return {
    verified: u.email_verified,
    email: maskEmail(u.email),
    codeSent: Boolean(last && last.live),
    resendAfterSeconds: last ? last.wait : 0,
  };
}

// Sends (or re-sends) a code. Throws CODE_TOO_SOON / RATE_LIMITED / EMAIL_UNAVAILABLE.
async function sendCode(userId, emailService = require('./emailService')) {
  if (!emailService.isConfigured() && !devCodes.enabled()) throw new AppError(503, "We can't send emails right now. Please try again later or contact support.", 'EMAIL_UNAVAILABLE');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const user = await db.withTransaction(async (c) => {
    const { rows: [u] } = await c.query('SELECT id, email, first_name, full_name, email_verified FROM users WHERE id=$1 FOR UPDATE', [userId]);
    if (u.email_verified) throw new AppError(409, 'Your email address is already verified.', 'ALREADY_VERIFIED');
    const { rows: [recent] } = await c.query(
      `SELECT count(*)::int AS n, bool_or(created_at > now() - make_interval(secs => $2)) AS too_soon
         FROM email_verification_codes WHERE user_id=$1 AND created_at > now() - interval '1 hour'`, [userId, C.REAUTH_CODE_GAP_MS / 1000]);
    if (recent.too_soon) throw new AppError(429, 'Please wait a minute before asking for a new code.', 'CODE_TOO_SOON');
    if (recent.n >= MAX_PER_HOUR) throw new AppError(429, 'Too many codes requested. Please wait a while and try again.', 'RATE_LIMITED');
    await c.query('UPDATE email_verification_codes SET used_at = now() WHERE user_id=$1 AND used_at IS NULL', [userId]);
    const { rows: [inserted] } = await c.query(
      `INSERT INTO email_verification_codes(user_id, email, code_hash, expires_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4)) RETURNING id`,
      [userId, u.email, codeHash(userId, u.email, code), CODE_MS / 1000]);
    return { ...u, codeId: inserted.id };
  });
  try {
    if (!emailService.isConfigured()) throw new Error('email not configured');
    await emailService.sendEmailVerificationCode(user.email, firstName(user), code);
  } catch (error) {
    if (devCodes.enabled()) {                 // local development only: keep the code, show it in the terminal
      devCodes.show('Email verification', user.email, code);
      return { email: maskEmail(user.email), resendAfterSeconds: C.REAUTH_CODE_GAP_MS / 1000, devShown: true,
        message: `We couldn't email ${maskEmail(user.email)}, so (development only) the code is in the server terminal. It expires in 10 minutes.` };
    }
    // A code that never reached the member doesn't count towards the 60-second wait or the hourly limit.
    await db.query('DELETE FROM email_verification_codes WHERE id=$1', [user.codeId]);
    console.error('Email verification code delivery failed:', error.message);
    throw new AppError(503, "We couldn't send the code. Please try again later.", 'EMAIL_SEND_FAILED');
  }
  return { email: maskEmail(user.email), resendAfterSeconds: C.REAUTH_CODE_GAP_MS / 1000,
    message: `We sent a 6-digit code to ${maskEmail(user.email)}. It expires in 10 minutes.` };
}

// Checks the code; on success the email is verified. Wrong codes count (the count is committed).
async function verify(userId, code, emailService = require('./emailService')) {
  if (!/^\d{6}$/.test(String(code || ''))) throw new AppError(422, 'Enter the 6-digit code from the email.', 'CODE_INVALID');
  const result = await db.withTransaction(async (c) => {
    const { rows: [u] } = await c.query('SELECT id, email, first_name, full_name, email_verified FROM users WHERE id=$1 FOR UPDATE', [userId]);
    if (u.email_verified) return { already: true, user: u };
    const { rows: [row] } = await c.query(
      `SELECT * FROM email_verification_codes WHERE user_id=$1 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [userId]);
    if (!row || new Date(row.expires_at) <= new Date() || row.attempts >= MAX_ATTEMPTS || row.email.toLowerCase() !== u.email.toLowerCase()) {
      return { error: new AppError(403, 'This code has expired. Ask for a new one.', 'CODE_EXPIRED') };
    }
    const ok = crypto.timingSafeEqual(Buffer.from(codeHash(userId, u.email, code)), Buffer.from(row.code_hash));
    if (!ok) {
      const { rows: [after] } = await c.query('UPDATE email_verification_codes SET attempts = attempts + 1 WHERE id=$1 RETURNING attempts', [row.id]);
      if (after.attempts >= MAX_ATTEMPTS) await c.query('UPDATE email_verification_codes SET used_at = now() WHERE id=$1', [row.id]);
      const left = MAX_ATTEMPTS - after.attempts;
      return { error: left > 0
        ? new AppError(403, `That code isn't right. You have ${left} ${left === 1 ? 'try' : 'tries'} left.`, 'WRONG_CODE')
        : new AppError(403, 'That code isn\'t right and has now expired. Ask for a new one.', 'CODE_EXPIRED') };
    }
    await c.query('UPDATE email_verification_codes SET used_at = now() WHERE id=$1', [row.id]);
    await c.query(
      `UPDATE users SET email_verified = true, email_verification_hash = NULL, email_verification_expires_at = NULL, updated_at = now() WHERE id=$1`, [userId]);
    await audit(c, { userId, action: 'auth.email_verified', entityType: 'user', entityId: userId, details: { method: 'code' } });
    return { verified: true, user: u };
  });
  if (result.error) throw result.error;          // thrown after commit, so wrong tries are counted
  if (result.verified && emailService.isConfigured()) {
    const base = process.env.APP_URL || process.env.APP_BASE_URL;
    if (base) {
      emailService.sendWelcome(result.user.email, firstName(result.user), new URL('/home', base).toString())
        .catch((e) => console.error('Welcome email delivery failed:', e.message));
    }
  }
  return { verified: true, message: result.already ? 'Your email address is already verified.' : 'Your email address is verified.' };
}

module.exports = { status, sendCode, verify, maskEmail };

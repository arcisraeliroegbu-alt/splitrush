// Registration, login, password reset, Google sign-in, profile and email verification.
const bcrypt = require('../utils/passwordHash');   // bcrypt on worker threads (audit H4)
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { passport, configureGoogleStrategy } = require('../config/passport');
const { clearGoogleOAuthCookie } = require('../config/googleOAuthSession');
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');
const { notify } = require('../services/notificationService');
const { isSafeReturnPath } = require('../utils/returnPath');
const emailService = require('../services/emailService');
const paystackFunding = require('../services/paystackFundingService');
const C = require('../config/constants');
const passwordPolicy = require('../utils/passwordPolicy');
const cooldown = require('../services/securityCooldown');
const reauth = require('../services/reauthService');
const emailVerification = require('../services/emailVerificationService');
const emailChanges = require('../utils/emailChanges');
const loginThrottle = require('../services/loginThrottle');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const sessionLifetime = 8 * 60 * 60 * 1000;
// Compared against when there is no real hash, so a wrong email takes as long as a wrong password.
const dummyPasswordHash = require('bcryptjs').hashSync('splitrush-dummy-login-password', 12);
const JOIN_LISTING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Where to send someone after Google sign-in: back to the listing they were joining (path built
// here from a validated id, never from user input) if it is still live, otherwise the dashboard.
async function joinDestination(listingId) {
  if (!listingId || !JOIN_LISTING_ID.test(listingId)) return '/home';
  try {
    const { rows: [listing] } = await db.query(
      `SELECT s.id FROM subscriptions s JOIN services sv ON sv.id = s.service_id
        WHERE s.id = $1 AND s.status = 'active' AND s.approval_status = 'approved'
          AND sv.status = 'active' AND sv.eligibility_status = 'approved'`,
      [listingId]);
    return listing ? `/subscriptions/${listing.id}?join=1` : '/home';
  } catch {
    return '/home';
  }
}

function appBaseUrl() {
  return process.env.APP_URL || process.env.APP_BASE_URL;
}

// SameSite=Lax (not Strict): links from emails and other sites must arrive signed in. Changes are
// still protected: every POST/PUT/PATCH/DELETE needs the double-submit CSRF token, and Lax never
// sends the cookie on cross-site POSTs.
function setSessionCookie(res, user) {
  const token = jwt.sign(
    // sid: this session's own id, so logout can end exactly this session on the server (audit M1).
    { sub: user.id, tokenVersion: user.token_version, sid: crypto.randomUUID() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '8h' },
  );
  res.cookie('token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: sessionLifetime,
  });
}

// Older verification links (sent before codes replaced them) still work through verifyEmail below.
async function sendWelcomeEmail(email, name) {
  if (!appBaseUrl()) {
    console.warn('APP_URL is not configured; welcome email delivery is unavailable.');
    return false;
  }
  if (!emailService.isConfigured()) {
    console.warn('Resend email delivery is not configured; welcome email was not sent.');
    return false;
  }
  try {
    await emailService.sendWelcome(email, name, new URL('/home', appBaseUrl()).toString());
    return true;
  } catch (error) {
    console.error('Welcome email delivery failed:', error);
    return false;
  }
}

function googleFailure(res, code, mode = 'signup') {
  const authMode = mode === 'login' ? 'login' : 'signup';
  return res.redirect(`/?auth_error=${encodeURIComponent(code)}&auth_mode=${authMode}`);
}

exports.register = asyncHandler(async (req, res) => {
  const { email, password, phone, firstName, lastName, username } = req.body;
  const fullName = `${firstName} ${lastName}`.trim();
  const hash = await bcrypt.hash(password, 12);
  let user;

  try {
    user = await db.withTransaction(async (client) => {
      const { rows: [created] } = await client.query(
        `INSERT INTO users(email, username, first_name, last_name, full_name, phone, password_hash, role, terms_version, terms_accepted_at)
         VALUES (lower($1), lower($2), $3, $4, $5, $6, $7, 'user', $8, now())
         RETURNING id, email, role, token_version`,
        [email, username, firstName, lastName, fullName, phone, hash, C.TERMS_VERSION],
      );
      await client.query('INSERT INTO owner_profiles(user_id) VALUES ($1)', [created.id]);
      await client.query(
        "INSERT INTO wallets(user_id, currency) VALUES ($1, 'NGN') ON CONFLICT (user_id) DO NOTHING",
        [created.id],
      );
      await notify(client, created.id, 'verify_email', 'Verify your email address.');
      // Paystack wallet account, requested in the background (consent is part of the Terms just accepted).
      created.paystackAccountId = await paystackFunding.queueAccount(client, created.id);
      return created;
    });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'users_email_unique') {
      throw new AppError(409, 'An account with this email already exists', 'EMAIL_IN_USE');
    }
    if (error.code === '23505' && error.constraint === 'users_username_unique') {
      throw new AppError(409, 'That username is already taken', 'USERNAME_IN_USE');
    }
    if (error.code === '23505' && error.constraint === 'users_phone_unique') {
      throw new AppError(409, 'That phone number is already registered', 'PHONE_IN_USE');
    }
    throw error;
  }

  paystackFunding.kick(user.paystackAccountId);     // never delays or fails the signup
  // A 6-digit code to verify the address (owner decision, 2026-12-06); the member enters it on
  // /home/verify-email before using SplitRush. A delivery problem never fails the sign-up: the page
  // lets them ask for a new code.
  let emailVerificationSent = false;
  try { await emailVerification.sendCode(user.id); emailVerificationSent = true; } catch (error) {
    console.warn('Sign-up verification code not sent:', error.code || error.message);
  }
  setSessionCookie(res, user);
  res.status(201).json({
    id: user.id,
    email: user.email,
    role: user.role,
    emailVerificationSent,
  });
});

exports.verifyEmail = asyncHandler(async (req, res) => {
  const token = req.query.token;
  let state = 'invalid';
  let verifiedUser;
  if (typeof token === 'string' && /^[a-f0-9]{64}$/i.test(token)) {
    const result = await db.withTransaction(async (client) => {
      const { rows: [user] } = await client.query(
        `SELECT id, email, first_name, full_name, email_verified,
                email_verification_expires_at > now() AS token_is_current
           FROM users WHERE email_verification_hash = $1 FOR UPDATE`,
        [sha256(token)],
      );
      if (!user) return { state: 'invalid' };
      if (user.email_verified) return { state: 'invalid' };
      if (!user.token_is_current) return { state: 'expired' };
      await client.query(
        `UPDATE users
            SET email_verified = true, email_verification_hash = NULL,
                email_verification_expires_at = NULL, updated_at = now()
          WHERE id = $1`,
        [user.id],
      );
      return { state: 'verified', user };
    });
    state = result.state;
    verifiedUser = result.user;
  }
  if (verifiedUser) {
    const name = verifiedUser.first_name || String(verifiedUser.full_name || '').split(/\s+/)[0] || 'there';
    await sendWelcomeEmail(verifiedUser.email, name);
  }
  const messages = {
    verified: { heading: 'Email verified', message: 'Your email address is verified. You can continue using SplitRush.' },
    expired: { heading: 'Verification link expired', message: 'This verification link has expired. Request a new link from your dashboard.' },
    invalid: { heading: 'Invalid verification link', message: 'This verification link is invalid or has already been used.' },
  };
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
  res.render('pages/email-verification', {
    title: `${messages[state].heading} | SplitRush`,
    state,
    ...messages[state],
  });
});

exports.login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  // Per-account and per-IP limits (audit H3), counted before the (slow) password check.
  try {
    await loginThrottle.before({ email, ip: req.ip });
  } catch (error) {
    if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
    throw error;
  }
  const { rows: [user] } = await db.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
  if (!user) {
    await bcrypt.compare(password, dummyPasswordHash);
    throw new AppError(401, 'Invalid email or password');
  }
  if (!user.password_hash) {
    await bcrypt.compare(password, dummyPasswordHash);
    throw new AppError(401, "This account uses Google sign-in. Use 'Continue with Google' or reset your password to add one.");
  }
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) throw new AppError(401, 'Invalid email or password');
  await loginThrottle.succeeded({ email, ip: req.ip });
  if (user.account_status !== 'active') throw new AppError(403, 'Account is not active');

  setSessionCookie(res, user);
  res.json({
    id: user.id,
    email: user.email,
    role: user.role,
    emailVerified: user.email_verified,
  });
});

// Email verification by code: status for the page, (re)send a code, and check a code.
exports.emailVerificationStatus = asyncHandler(async (req, res) => res.json(await emailVerification.status(req.user.id)));
exports.sendEmailVerificationCode = asyncHandler(async (req, res) => res.status(202).json(await emailVerification.sendCode(req.user.id)));
exports.verifyEmailCode = asyncHandler(async (req, res) => res.json(await emailVerification.verify(req.user.id, req.body.code)));
// Older clients: "resend verification" now sends a new code.
exports.resendVerification = asyncHandler(async (req, res) => {
  try {
    const sent = await emailVerification.sendCode(req.user.id);
    return res.status(202).json({ ...sent, emailVerificationSent: true });
  } catch (error) {
    if (error.code === 'ALREADY_VERIFIED') return res.json({ message: error.message, alreadyVerified: true, emailVerificationSent: false });
    throw error;
  }
});

exports.requestPasswordReset = asyncHandler(async (req, res) => {
  if (!emailService.isConfigured()) {
    throw new AppError(503, 'Password reset email is not configured. Please contact support.');
  }

  const { rows: [user] } = await db.query(
    'SELECT id, email, first_name, full_name FROM users WHERE lower(email) = lower($1)',
    [req.body.email],
  );
  if (!user) {
    return res.status(202).json({ message: 'If an account exists for that email, a reset link will be sent.' });
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256(rawToken);
  await db.withTransaction(async (client) => {
    await client.query(
      'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
      [user.id],
    );
    await client.query(
      `INSERT INTO password_reset_tokens(token_hash, user_id, expires_at)
       VALUES ($1, $2, now() + interval '30 minutes')`,
      [tokenHash, user.id],
    );
  });

  const resetUrl = new URL('/reset-password', appBaseUrl());
  resetUrl.searchParams.set('token', rawToken);

  try {
    const name = user.first_name || String(user.full_name || '').split(/\s+/)[0] || 'there';
    await emailService.sendPasswordReset(user.email, resetUrl.toString(), name);
  } catch (error) {
    await db.query('DELETE FROM password_reset_tokens WHERE token_hash = $1', [tokenHash]);
    console.error('Password reset email delivery failed:', error);
    throw new AppError(503, 'We could not send the reset email. Please try again later.');
  }

  res.status(202).json({ message: 'If an account exists for that email, a reset link will be sent.' });
});

exports.completePasswordReset = asyncHandler(async (req, res) => {
  // A dead or made-up link is refused before the (slow) hash is made (audit H4).
  const { rows: [live] } = await db.query(
    'SELECT 1 FROM password_reset_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()', [sha256(req.body.token)]);
  if (!live) throw new AppError(400, 'This password reset link is invalid or has expired');
  const newPasswordHash = await bcrypt.hash(req.body.password, 12);
  const updated = await db.withTransaction(async (client) => {
    const { rows: [reset] } = await client.query(
      `SELECT user_id FROM password_reset_tokens
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
       FOR UPDATE`,
      [sha256(req.body.token)],
    );
    if (!reset) return false;
    const { rows: [owner] } = await client.query('SELECT email, username, first_name, last_name, phone FROM users WHERE id = $1', [reset.user_id]);
    const problem = passwordPolicy.accountProblem(req.body.password, owner);
    if (problem) throw new AppError(422, problem, 'PASSWORD_INVALID');

    // credentials_changed_at: a payout account added soon after gets the payout hold (Settings, S2).
    await client.query(
      `UPDATE users SET password_hash = $1, token_version = token_version + 1, credentials_changed_at = now(), updated_at = now()
        WHERE id = $2`,
      [newPasswordHash, reset.user_id],
    );
    await emailChanges.cancelPending(client, reset.user_id);   // a thief's pending email-change link stops working
    await loginThrottle.clearAccount(owner.email, client);       // the owner can sign in again straight away
    await client.query(
      'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
      [reset.user_id],
    );
    // Security cooldown (design/WITHDRAWALS.md Part 4B) and the alert that mentions it.
    const pausedUntil = await cooldown.start(client, reset.user_id);
    await notify(client, reset.user_id, 'security_alert',
      `Your SplitRush password was reset. ${cooldown.pauseText(pausedUntil)} If this wasn't you, contact support immediately.`);
    return true;
  });

  if (!updated) throw new AppError(400, 'This password reset link is invalid or has expired');
  res.json({ message: 'Password updated. You can now sign in.' });
});

exports.googleStart = (req, res, next) => {
  const mode = req.query.mode === 'login' ? 'login' : 'signup';
  if (!configureGoogleStrategy()) return googleFailure(res, 'google_unavailable', mode);
  if (!req.session) return next(new Error('Google OAuth session middleware is not configured'));
  req.session.googleAuthMode = mode;
  // Listing the visitor was joining before signing in. Only a UUID is stored; the redirect target is
  // built from it after sign-in and only if that listing is still live.
  const join = typeof req.query.join === 'string' && JOIN_LISTING_ID.test(req.query.join) ? req.query.join : null;
  req.session.googleJoinListing = join;
  // The signed-in page to return to afterwards (e.g. the page an email link opened). Own paths only.
  req.session.googleNext = isSafeReturnPath(req.query.next) ? req.query.next : null;
  return passport.authenticate('google', {
    scope: ['openid', 'email', 'profile'],
    prompt: 'select_account',
  })(req, res, next);
};

exports.googleCallback = (req, res, next) => {
  const mode = req.session && req.session.googleAuthMode === 'login' ? 'login' : 'signup';
  const joinListing = req.session && JOIN_LISTING_ID.test(String(req.session.googleJoinListing || ''))
    ? req.session.googleJoinListing
    : null;
  const nextPath = req.session && isSafeReturnPath(req.session.googleNext) ? req.session.googleNext : null;
  const finish = (callback) => {
    if (!req.session) {
      clearGoogleOAuthCookie(res);
      return callback();
    }
    req.session.destroy((error) => {
      if (error) return next(error);
      clearGoogleOAuthCookie(res);
      return callback();
    });
  };

  if (req.query.error) {
    return finish(() => googleFailure(res, 'google_cancelled', mode));
  }
  if (!configureGoogleStrategy()) {
    return finish(() => googleFailure(res, 'google_unavailable', mode));
  }

  return passport.authenticate('google', { session: false }, (error, user, info) => {
    if (error) console.error('Google sign-in failed:', error);
    if (!user) {
      const code = info && info.code === 'google_account_inactive'
        ? 'google_account_inactive'
        : 'google_failed';
      return finish(() => googleFailure(res, code, mode));
    }
    return finish(() => {
      setSessionCookie(res, user);
      // A brand-new Google account has no phone number, which Paystack needs for the wallet account:
      // ask for it (and the Terms) once, then continue to where they were going.
      const setup = (destination) => (user.isNewGoogleAccount && paystackFunding.enabled()
        ? `/home/wallet-setup?next=${encodeURIComponent(destination)}` : destination);
      if (!joinListing) return res.redirect(setup(nextPath || '/home'));
      return joinDestination(joinListing).then((destination) => res.redirect(setup(destination)));
    });
  })(req, res, next);
};

exports.logout = asyncHandler(async (req, res) => {
  // The session itself ends on the server, so a copy of the cookie stops working too (audit M1).
  const token = req.cookies && req.cookies.token;
  if (typeof token === 'string' && token) {
    let payload = null;
    try { payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] }); } catch { /* already invalid */ }
    if (payload && payload.sid && payload.exp && /^[0-9a-f-]{36}$/i.test(String(payload.sid)) && /^[0-9a-f-]{36}$/i.test(String(payload.sub))) {
      await db.query(
        `INSERT INTO revoked_sessions(sid, user_id, expires_at) VALUES ($1, $2, to_timestamp($3))
         ON CONFLICT (sid) DO NOTHING`, [payload.sid, payload.sub, payload.exp]);
      if (Math.random() < 0.02) db.query('DELETE FROM revoked_sessions WHERE expires_at < now()').catch(() => {});
    }
  }
  // A "Confirm it's you" grant in this browser stops working too (design/WITHDRAWALS.md §4C.4).
  await reauth.revokeFromCookie(req.cookies && req.cookies[reauth.COOKIE]);
  reauth.clearCookie(res);
  res.clearCookie('token');
  res.json({ ok: true });
});

exports.me = (req, res) => res.json(req.user);
exports.setSessionCookie = setSessionCookie;   // Settings re-issues this device's session after a password change

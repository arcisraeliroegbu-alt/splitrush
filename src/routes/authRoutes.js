const router = require('express').Router();
const { z } = require('zod');
const { text } = require('../utils/zodText');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/authController');
const authenticate = require('../middleware/authenticate').allowUnverified;   // members verify their email here
const validate = require('../middleware/validate');
const passwordPolicy = require('../utils/passwordPolicy');

const createLimiter = (options) => rateLimit({
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.', code: 'RATE_LIMITED' }),
  ...options,
});
// Per-IP limits are generous because many users can share one carrier IP (security audit F2); the
// tight limits are per account (loginThrottle for sign-in, per email for reset requests).
const registerLimiter = createLimiter({ windowMs: 60 * 60 * 1000, limit: 60 });
const loginLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `${req.ip}:${email}`;
  },
});
// Reset: asking for a link and using one are counted separately.
const resetRequestLimiter = createLimiter({ windowMs: 60 * 60 * 1000, limit: 30 });
const resetEmailLimiter = createLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `reset:${typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''}`,
});
const resetCompleteLimiter = createLimiter({ windowMs: 60 * 60 * 1000, limit: 30 });
// Google: starting and coming back are counted separately (one sign-in uses both).
const googleStartLimiter = createLimiter({ windowMs: 15 * 60 * 1000, limit: 60 });
const googleCallbackLimiter = createLimiter({ windowMs: 15 * 60 * 1000, limit: 60 });
// Email verification by code: per signed-in user (the service also allows 3 codes an hour, 60 s apart,
// and 5 tries per code).
const perUser = (windowMs, limit) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.user.id,
  handler: (_req, res) => res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.', code: 'RATE_LIMITED' }),
});
const codeSendLimiter = perUser(60 * 60 * 1000, 6);
const resendLimiter = perUser(60 * 60 * 1000, 3);         // per signed-in user, not per IP
const codeCheckLimiter = perUser(15 * 60 * 1000, 10);

const registerSchema = z.object({
  firstName: text('Enter your first name', 'Enter a valid first name')
    .trim().min(1, 'Enter your first name').max(60, 'First name must be 60 characters or fewer'),
  lastName: text('Enter your last name', 'Enter a valid last name')
    .trim().min(1, 'Enter your last name').max(60, 'Last name must be 60 characters or fewer'),
  username: text('Choose a username', 'Enter a valid username')
    .trim().min(3, 'Username must be at least 3 characters').max(30, 'Username must be 30 characters or fewer')
    .regex(/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers and underscores')
    .transform((value) => value.toLowerCase()),
  email: text('Enter your email address', 'Enter a valid email address')
    .trim().email('Enter a valid email address').max(254, 'Email address must be 254 characters or fewer')
    .transform((value) => value.toLowerCase()),
  password: passwordPolicy.newPassword(),
  phone: text('Enter your phone number', 'Enter a valid Nigerian phone number')
    .regex(/^\+234[1-9][0-9]{9}$/, 'Enter a valid Nigerian phone number'),
  acceptTerms: z.literal(true, { error: 'You must agree to the Terms and Privacy Policy' }),
}).superRefine((body, ctx) => {
  const problem = passwordPolicy.accountProblem(body.password, body);
  if (problem) ctx.addIssue({ code: 'custom', path: ['password'], message: problem });
});
const emailSchema = z.object({
  email: z.string().trim().email('Enter a valid email address').max(254).transform((value) => value.toLowerCase()),
});
router.get('/csrf', (req, res) => res.json({ ok: true }));
router.post('/register', registerLimiter, validate(registerSchema), c.register);
router.post('/login', loginLimiter, validate(z.object({
  email: z.string().trim().email('Enter a valid email address').max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1, 'Enter your password').max(128, 'Password must be 128 characters or fewer'),
})), c.login);
router.post('/password-reset/request', resetRequestLimiter, validate(emailSchema), resetEmailLimiter, c.requestPasswordReset);
router.post('/password-reset/complete', resetCompleteLimiter, validate(z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/i),
  password: passwordPolicy.newPassword(),
})), c.completePasswordReset);
router.get('/google', googleStartLimiter, c.googleStart);
router.get('/google/callback', googleCallbackLimiter, c.googleCallback);
router.post('/logout', c.logout);
router.post('/resend-verification', authenticate, resendLimiter, c.resendVerification);
router.get('/email-verification', authenticate, c.emailVerificationStatus);
router.post('/email-verification/code', authenticate, codeSendLimiter, c.sendEmailVerificationCode);
router.post('/email-verification', authenticate, codeCheckLimiter, validate(z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from the email'),
}).strict()), c.verifyEmailCode);
// Admin second step (audit M-8): send and check the sign-in code of this session.
const adminSessions = require('../services/adminSessionService');
const { asyncHandler } = require('../utils/errors');
router.post('/admin-code/send', authenticate, perUser(60 * 60 * 1000, 10),
  asyncHandler(async (req, res) => res.status(202).json(await adminSessions.sendCode(req.user))));
router.post('/admin-code', authenticate, perUser(15 * 60 * 1000, 10), validate(z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from the email'),
}).strict()), asyncHandler(async (req, res) => res.json(await adminSessions.verify(req.user, req.session_token, req.body.code))));
router.get('/me', authenticate, c.me);
module.exports = router;

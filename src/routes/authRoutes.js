const router = require('express').Router();
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/authController');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const passwordPolicy = require('../utils/passwordPolicy');

const rateLimitMessage = { message: { error: 'Too many attempts. Please wait a few minutes and try again.' } };
const createLimiter = (options) => rateLimit({
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json(rateLimitMessage),
  ...options,
});
const registerLimiter = createLimiter({ windowMs: 60 * 60 * 1000, limit: 20 });
const loginLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `${req.ip}:${email}`;
  },
});
const resetLimiter = createLimiter({ windowMs: 60 * 60 * 1000, limit: 5 });
const googleLimiter = createLimiter({ windowMs: 15 * 60 * 1000, limit: 10 });
const resendLimiter = createLimiter({ windowMs: 60 * 60 * 1000, limit: 3 });
// Email verification by code: per signed-in user (the service also allows 3 codes an hour, 60 s apart,
// and 5 tries per code).
const perUser = (windowMs, limit) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.user.id,
  handler: (_req, res) => res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.', code: 'RATE_LIMITED' }),
});
const codeSendLimiter = perUser(60 * 60 * 1000, 6);
const codeCheckLimiter = perUser(15 * 60 * 1000, 10);

const registerSchema = z.object({
  firstName: z.string({ required_error: 'Enter your first name', invalid_type_error: 'Enter a valid first name' })
    .trim().min(1, 'Enter your first name').max(60, 'First name must be 60 characters or fewer'),
  lastName: z.string({ required_error: 'Enter your last name', invalid_type_error: 'Enter a valid last name' })
    .trim().min(1, 'Enter your last name').max(60, 'Last name must be 60 characters or fewer'),
  username: z.string({ required_error: 'Choose a username', invalid_type_error: 'Enter a valid username' })
    .trim().min(3, 'Username must be at least 3 characters').max(30, 'Username must be 30 characters or fewer')
    .regex(/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers and underscores')
    .transform((value) => value.toLowerCase()),
  email: z.string({ required_error: 'Enter your email address', invalid_type_error: 'Enter a valid email address' })
    .trim().email('Enter a valid email address').max(254, 'Email address must be 254 characters or fewer')
    .transform((value) => value.toLowerCase()),
  password: passwordPolicy.newPassword(),
  phone: z.string({ required_error: 'Enter your phone number', invalid_type_error: 'Enter a valid Nigerian phone number' })
    .regex(/^\+234[1-9][0-9]{9}$/, 'Enter a valid Nigerian phone number'),
  acceptTerms: z.literal(true, { errorMap: () => ({ message: 'You must agree to the Terms and Privacy Policy' }) }),
}).superRefine((body, ctx) => {
  const problem = passwordPolicy.accountProblem(body.password, body);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['password'], message: problem });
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
router.post('/password-reset/request', resetLimiter, validate(emailSchema), c.requestPasswordReset);
router.post('/password-reset/complete', resetLimiter, validate(z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/i),
  password: passwordPolicy.newPassword(),
})), c.completePasswordReset);
router.get('/google', googleLimiter, c.googleStart);
router.get('/google/callback', googleLimiter, c.googleCallback);
router.post('/logout', c.logout);
router.post('/resend-verification', authenticate, resendLimiter, c.resendVerification);
router.get('/email-verification', authenticate, c.emailVerificationStatus);
router.post('/email-verification/code', authenticate, codeSendLimiter, c.sendEmailVerificationCode);
router.post('/email-verification', authenticate, codeCheckLimiter, validate(z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from the email'),
}).strict()), c.verifyEmailCode);
router.get('/me', authenticate, c.me);
module.exports = router;

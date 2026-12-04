// /api/settings (design/SETTINGS.md §11): signed-in only, CSRF-protected (app-wide), validated, and
// rate-limited per USER (§12.4). The user id comes from the session; no route takes one.
const router = require('express').Router();
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const passwordPolicy = require('../utils/passwordPolicy');
const c = require('../controllers/settingsController');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const perUser = (windowMs, limit, extra = {}) => rateLimit({
  windowMs,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user.id,
  handler: (_req, res) => res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.', code: 'RATE_LIMITED' }),
  ...extra,
});

// Wrong current password: 5 per 15 minutes per user, shared by every route that asks for it.
const wrongPassword = perUser(15 * MINUTE, 5, {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 403,
});
const limits = {
  profile: perUser(HOUR, 20),
  emailChange: perUser(HOUR, 3),
  resolve: perUser(HOUR, 10),
  savePayout: perUser(24 * HOUR, 3),
  revoke: perUser(HOUR, 5),
  notifications: perUser(HOUR, 30),
};

const password = z.string({ required_error: 'Enter your current password' }).min(1, 'Enter your current password').max(128);
const accountFields = {
  bankCode: z.string().trim().min(2).max(20).regex(/^[A-Za-z0-9]+$/, 'Choose your bank from the list'),
  accountNumber: z.string().trim().regex(/^\d{10}$/, 'Account numbers are 10 digits'),
};

router.use(authenticate);

router.get('/', c.overview);
router.patch('/profile', limits.profile, validate(z.object({
  displayName: z.string({ required_error: 'Enter your display name' }).max(200),
}).strict()), c.updateProfile);

router.post('/email/change', limits.emailChange, wrongPassword, validate(z.object({
  newEmail: z.string().trim().email('Enter a valid email address').max(254).transform((v) => v.toLowerCase()),
  password,
}).strict()), c.startEmailChange);
router.post('/email/cancel', limits.profile, c.cancelEmailChange);

router.post('/payout-account/resolve', limits.resolve, validate(z.object(accountFields).strict()), c.resolvePayoutAccount);
router.post('/payout-account', limits.savePayout, wrongPassword, validate(z.object({ ...accountFields, password }).strict()), c.savePayoutAccount);

router.patch('/notifications', limits.notifications, validate(z.object({ emailReminders: z.boolean() }).strict()), c.setNotifications);

router.post('/password', wrongPassword, validate(z.object({
  currentPassword: password,
  newPassword: passwordPolicy.newPassword(),
  confirmPassword: z.string(),
}).strict().refine((b) => b.newPassword === b.confirmPassword, { path: ['confirmPassword'], message: "The new passwords don't match" })), c.changePassword);

router.post('/sessions/revoke-others', limits.revoke, c.revokeOtherSessions);

module.exports = router;

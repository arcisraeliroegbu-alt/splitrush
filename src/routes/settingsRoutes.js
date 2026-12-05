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
  legalName: perUser(HOUR, 10),
  pin: perUser(HOUR, 10),
};
// "Confirm it's you" (design/WITHDRAWALS.md Part 4C): wrong passwords (and wrong codes) count towards
// their own 5 per 15 minutes per user; codes are also limited per code and per hour in reauthService.
const confirmWrong = perUser(15 * MINUTE, 5, {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 403,
});
const purpose = z.enum(['payout_account', 'legal_name', 'pin_set', 'pin_reset']);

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
// Needs a payout_account grant from "Confirm it's you" (cookie); no password in the body any more.
router.post('/payout-account', limits.savePayout, validate(z.object(accountFields).strict()), c.savePayoutAccount);

router.get('/confirm', c.confirmMethod);
router.post('/confirm/code', validate(z.object({ purpose }).strict()), c.sendConfirmCode);
router.post('/confirm', confirmWrong, validate(z.object({
  purpose,
  password: z.string().min(1).max(128).optional(),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code').optional(),
}).strict()), c.confirm);

// Withdrawal PIN (design/WITHDRAWALS.md Part 4A). Set and reset need a grant; change needs the current PIN.
const PIN_LEN = require('../config/constants').WITHDRAWAL_PIN_LENGTH;
const pinField = z.string().regex(new RegExp(`^\\d{${PIN_LEN}}$`), `Your PIN must be ${PIN_LEN} digits`);
router.post('/pin', limits.pin, validate(z.object({ pin: pinField, confirmPin: z.string() }).strict()), c.setPin);
router.post('/pin/change', limits.pin, validate(z.object({ currentPin: pinField, pin: pinField, confirmPin: z.string() }).strict()), c.changePin);
router.post('/pin/reset', limits.pin, validate(z.object({ pin: pinField, confirmPin: z.string() }).strict()), c.resetPin);
// Legal name: first set needs nothing; a later change needs a legal_name grant.
router.put('/legal-name', limits.legalName, validate(z.object({
  legalName: z.string({ required_error: 'Enter your full name' }).max(200),
}).strict()), c.setLegalName);

router.patch('/notifications', limits.notifications, validate(z.object({ emailReminders: z.boolean() }).strict()), c.setNotifications);

router.post('/password', wrongPassword, validate(z.object({
  currentPassword: password,
  newPassword: passwordPolicy.newPassword(),
  confirmPassword: z.string(),
}).strict().refine((b) => b.newPassword === b.confirmPassword, { path: ['confirmPassword'], message: "The new passwords don't match" })), c.changePassword);

router.post('/sessions/revoke-others', limits.revoke, c.revokeOtherSessions);

module.exports = router;

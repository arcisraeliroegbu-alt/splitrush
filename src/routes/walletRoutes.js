const router = require('express').Router();
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');
const c = require('../controllers/walletController');
const C = require('../config/constants');
const { normalizeNigerianPhone } = require('../utils/phone');
const idParam = validate(z.object({ id: z.string().uuid() }), 'params');
const rateLimit = require('express-rate-limit');
// Withdrawals (design/WITHDRAWALS.md Part 12): per-user limits.
const perUser = (windowMs, limit) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.user.id,
  handler: (_req, res) => res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.', code: 'RATE_LIMITED' }),
});
const HOUR = 60 * 60 * 1000;
const withdrawLimits = { status: perUser(HOUR, 60), quote: perUser(HOUR, 30), confirm: perUser(HOUR, 5), history: perUser(HOUR, 60) };
const withdrawBody = { amount: z.number().int().positive().max(100000000), source: z.enum(['spending', 'earnings']) };

router.use(authenticate);

router.get('/', c.get);
router.post('/virtual-account', c.provisionVirtualAccount);
router.post('/funding', idempotency, validate(z.object({
  amount: z.number().int().min(100000).max(2000000),
})), c.startFunding);
router.get('/funding/:id', idParam, c.fundingStatus);
// Paystack dedicated account (PAYMENT_PROVIDER=paystack): status, setup (phone + Terms), the amount
// screen, and "I've sent the money". Amounts are checked on the server; nothing is credited here.
router.get('/dedicated-account', c.dedicatedAccount);
router.post('/dedicated-account', validate(z.object({
  // Any common Nigerian format, stored as +234XXXXXXXXXX. A number that can't be read stays as typed and
  // the service refuses it with "Enter a valid Nigerian phone number" (PHONE_REQUIRED).
  phone: z.string().max(30).transform((value) => normalizeNigerianPhone(value) || value.trim()).optional(),
  termsAccepted: z.literal(true).optional(),
}).strict()), c.setupDedicatedAccount);
router.post('/dedicated-account/intent', validate(z.object({
  amount: z.number().int().min(100000).max(5000000).optional(),
}).strict()), c.dedicatedAccountIntent);
router.post('/dedicated-account/requery', c.dedicatedAccountRequery);
router.post('/dedicated-account/check', c.dedicatedAccountCheck);
router.post('/funding/:id/cancel', idParam, c.cancelFunding);
router.post('/pay', idempotency, validate(z.object({
  subscriptionId: z.string().uuid(),
  joinRequestId: z.string().uuid().optional(),
  termsAccepted: z.literal(true),
  inviteEmail: z.string().trim().toLowerCase().email().max(254).optional(),
})), c.payWithWallet);
router.post('/bank-transfer', idempotency, validate(z.object({
  subscriptionId: z.string().uuid(),
  joinRequestId: z.string().uuid().optional(),
  termsAccepted: z.literal(true),
  inviteEmail: z.string().trim().toLowerCase().email().max(254).optional(),
})), c.startBankTransfer);
router.post('/bank-transfer/:id/cancel', idParam, c.cancelBankTransfer);
router.get('/banks', c.banks);
// The active payout account (masked). Added or changed through the Settings backend
// (POST /api/settings/payout-account), also used by the Withdraw window.
router.get('/withdrawal-accounts', c.withdrawalAccounts);
router.get('/withdraw/status', withdrawLimits.status, c.withdrawStatus);
router.post('/withdraw/quote', withdrawLimits.quote, validate(z.object(withdrawBody).strict()), c.withdrawQuote);
// Idempotency is handled by withdrawalService itself (a stored wrong-PIN answer must never be replayed).
router.post('/withdrawals', withdrawLimits.confirm, validate(z.object({
  ...withdrawBody,
  pin: z.string().regex(new RegExp(`^\\d{${C.WITHDRAWAL_PIN_LENGTH}}$`), `Enter your ${C.WITHDRAWAL_PIN_LENGTH}-digit PIN`),
}).strict()), c.withdraw);
router.get('/withdrawals', withdrawLimits.history, c.withdrawals);

module.exports = router;

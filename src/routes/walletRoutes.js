const router = require('express').Router();
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');
const c = require('../controllers/walletController');
const idParam = validate(z.object({ id: z.string().uuid() }), 'params');

router.use(authenticate);

router.get('/', c.get);
router.post('/virtual-account', c.provisionVirtualAccount);
router.post('/funding', idempotency, validate(z.object({
  amount: z.number().int().min(100000).max(2000000),
})), c.startFunding);
router.get('/funding/:id', idParam, c.fundingStatus);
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
router.get('/withdrawal-accounts', c.withdrawalAccounts);
router.post('/withdrawal-accounts', validate(z.object({
  bankName: z.string().min(2).max(100),
  bankCode: z.string().min(3).max(20),
  accountNumber: z.string().regex(/^\d{10}$/),
})), c.addWithdrawalAccount);
router.post('/withdrawals', idempotency, validate(z.object({
  accountId: z.string().uuid(),
  amount: z.number().int().positive(),
  source: z.enum(['spending', 'earnings']).default('spending'),
})), c.withdraw);

module.exports = router;

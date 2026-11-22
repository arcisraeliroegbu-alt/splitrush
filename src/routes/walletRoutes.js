const router = require('express').Router();
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const idempotency = require('../middleware/idempotency');
const c = require('../controllers/walletController');

router.use(authenticate);

router.get('/', c.get);
router.post('/virtual-account', validate(z.object({
  bvn: z.string().regex(/^\d{11}$/).optional(),
  nin: z.string().regex(/^\d{11}$/).optional(),
}).refine((v) => v.bvn || v.nin, { message: 'A BVN or NIN is required' })), c.provisionVirtualAccount);
router.post('/pay', idempotency, validate(z.object({
  subscriptionId: z.string().uuid(),
  joinRequestId: z.string().uuid().optional(),
})), c.payWithWallet);
router.post('/bank-transfer', idempotency, validate(z.object({
  subscriptionId: z.string().uuid(),
  joinRequestId: z.string().uuid().optional(),
})), c.startBankTransfer);
router.post('/withdrawal-accounts', validate(z.object({
  bankName: z.string().min(2).max(100),
  bankCode: z.string().min(3).max(20),
  accountNumber: z.string().regex(/^\d{10}$/),
})), c.addWithdrawalAccount);
router.post('/withdrawals', idempotency, validate(z.object({
  accountId: z.string().uuid(),
  amount: z.number().int().positive(),
})), c.withdraw);

module.exports = router;

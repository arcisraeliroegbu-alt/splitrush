const router = require('express').Router();
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/authController');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');

// Strict limiter on credential endpoints slows password guessing.
const strict = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(10).max(128),
  fullName: z.string().min(2).max(100).optional(),
  phone: z.string().min(7).max(20).optional(),
  role: z.enum(['joiner', 'sharer']),                 // 'admin' can never be chosen here
});
router.post('/register', strict, validate(registerSchema), c.register);
router.post('/login', strict, validate(z.object({ email: z.string().email(), password: z.string().min(1) })), c.login);
router.post('/logout', c.logout);
router.get('/verify-email', validate(z.object({ token: z.string().length(64) }), 'query'), c.verifyEmail);
router.get('/me', authenticate, c.me);
module.exports = router;

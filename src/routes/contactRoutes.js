// POST /api/contact: the public contact form. CSRF applies (mounted after the csrf middleware);
// signed-in senders are linked to their account. 5 submissions per IP per hour.
const router = require('express').Router();
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const validate = require('../middleware/validate');
const optionalAuthenticate = require('../middleware/optionalAuthenticate');
const { asyncHandler } = require('../utils/errors');
const contact = require('../services/contactService');

const limiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: 'Too many messages. Please try again in an hour.', code: 'RATE_LIMITED' }),
});

const text = (min, max, label) => z.string({ required_error: `Enter ${label}`, invalid_type_error: `Enter ${label}` })
  .trim().min(min, `${label.charAt(0).toUpperCase()}${label.slice(1)} must be at least ${min} characters`)
  .max(max, `${label.charAt(0).toUpperCase()}${label.slice(1)} must be ${max} characters or fewer`);

const schema = z.object({
  fullName: text(2, 100, 'your full name'),
  email: z.string({ required_error: 'Enter your email address' }).trim().toLowerCase()
    .email('Enter a valid email address').max(254, 'Email address must be 254 characters or fewer'),
  category: z.enum(Object.keys(contact.CATEGORIES), { errorMap: () => ({ message: 'Choose a category' }) }),
  subject: text(3, 150, 'a subject'),
  message: text(20, 3000, 'a message'),
  reference: z.string().trim().max(60).optional()
    .transform((value) => value || undefined)
    .refine((value) => value === undefined || /^[A-Za-z0-9_-]{4,60}$/.test(value),
      'References are 4–60 letters, numbers, - or _'),
  website: z.string().max(200).optional(),          // honeypot (hidden field; people leave it empty)
  formToken: z.string().max(200).optional(),
}).strict();

router.post('/', limiter, optionalAuthenticate, validate(schema), asyncHandler(async (req, res) => {
  await contact.submit({ body: req.body, userId: req.user && req.user.id, ip: req.ip });
  res.status(201).json({ message: 'Your message has been sent. Our support team will review it and reply by email.' });
}));

module.exports = router;

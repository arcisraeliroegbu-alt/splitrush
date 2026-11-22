// Express app: security middleware first, webhook route before CSRF (Flutterwave can't send our CSRF token).
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const csrf = require('./middleware/csrf');
const authenticate = require('./middleware/authenticate');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const { asyncHandler } = require('./utils/errors');
const paymentService = require('./services/paymentService');

const app = express();
app.set('trust proxy', 1);                          // correct client IPs behind a proxy/load balancer (needed for rate limiting)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

app.use(helmet());                                  // secure HTTP headers
app.use(express.json({ limit: '100kb' }));          // small body limit blocks oversized payloads
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/api', rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false }));

app.use('/api/webhooks', require('./routes/webhookRoutes'));  // signature-verified instead of CSRF
app.use(csrf);

// Payment return page: shows ONLY the status the backend verified, never the query-string status.
app.get('/payments/return', authenticate, asyncHandler(async (req, res) => {
  const result = await paymentService.getStatusByReference(req.user.id, String(req.query.tx_ref || ''));
  res.render('payments/return', { result });
}));

app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api', require('./routes/subscriptionRoutes'));     // /subscriptions, /services, /join-requests
app.use('/api/memberships', require('./routes/membershipRoutes'));
app.use('/api/payments', require('./routes/paymentRoutes'));
app.use('/api/disputes', require('./routes/disputeRoutes'));
app.use('/api/owner', require('./routes/ownerRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use('/api/wallet', require('./routes/walletRoutes'));
app.use('/', require('./routes/public.routes'));
app.get('/health', (req, res) => res.json({ ok: true }));

app.use(notFound);
app.use(errorHandler);
module.exports = app;

// Express app: security middleware first, webhook route before CSRF (Flutterwave can't send our CSRF token).
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const { passport, configureGoogleStrategy } = require('./config/passport');
const { createGoogleOAuthSession } = require('./config/googleOAuthSession');
const rateLimit = require('express-rate-limit');
const csrf = require('./middleware/csrf');
const authenticate = require('./middleware/authenticate');
const requirePageLogin = require('./middleware/requirePageLogin');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const { asyncHandler } = require('./utils/errors');
const paymentService = require('./services/paymentService');
const { siteLocals } = require('./config/site');
const footerLinks = require('./config/footerLinks');

const app = express();
app.set('trust proxy', 1);                          // correct client IPs behind a proxy/load balancer (needed for rate limiting)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

app.use(helmet());                                  // secure HTTP headers
// Small body limit blocks oversized payloads. The Paystack webhook signature is an HMAC of the exact
// bytes received, so those requests also keep the raw body.
app.use(express.json({
  limit: '100kb',
  verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/webhooks/paystack')) req.rawBody = Buffer.from(buf); },
}));
app.use(cookieParser());
if (configureGoogleStrategy()) {
  app.use('/api/auth/google', createGoogleOAuthSession(), passport.initialize());
}
app.use('/api', rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false }));

app.use('/api/webhooks', require('./routes/webhookRoutes'));  // signature-verified instead of CSRF
app.use(csrf);
app.use(express.static(path.join(__dirname, '..', 'public')));
// Business facts (src/config/site.js) and footer links for every view; no database access.
app.use((req, res, next) => {
  res.locals.site = siteLocals();
  res.locals.footerLinks = footerLinks;
  next();
});

// Payment return page: shows ONLY the status the backend verified, never the query-string status.
app.get('/payments/return', requirePageLogin, asyncHandler(async (req, res) => {
  const result = await paymentService.getStatusByReference(req.user.id, String(req.query.tx_ref || ''));
  res.render('payments/return', { result });
}));

app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/contact', require('./routes/contactRoutes'));  // public contact form (CSRF, own rate limit)
app.use('/api', require('./routes/subscriptionRoutes'));     // /subscriptions, /services, /join-requests
app.use('/api/memberships', require('./routes/membershipRoutes'));
app.use('/api/payments', require('./routes/paymentRoutes'));
app.use('/api/disputes', require('./routes/disputeRoutes'));
app.use('/api/owner', require('./routes/ownerRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use('/api/wallet', require('./routes/walletRoutes'));
app.use('/api/notifications', require('./routes/notificationRoutes'));
app.use('/api/settings', require('./routes/settingsRoutes'));   // design/SETTINGS.md
app.use('/home', require('./routes/dashboardRoutes'));
app.use('/admin', require('./routes/adminPageRoutes'));
app.use('/', require('./routes/public.routes'));
app.get('/health', (req, res) => res.json({ ok: true }));

app.use(notFound);
app.use(errorHandler);
module.exports = app;

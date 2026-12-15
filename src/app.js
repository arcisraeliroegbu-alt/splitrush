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
const { avatarUri } = require('./utils/avatar');
const footerLinks = require('./config/footerLinks');
const { createHealthCheck, healthHandler } = require('./utils/healthCheck');

const app = express();
// Correct client IPs behind the host's proxies (rate limits depend on it): TRUST_PROXY_HOPS, default 1.
app.set('trust proxy', require('./config/environment').trustProxyHops());
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

app.use(helmet());                                  // secure HTTP headers
// Uptime check (UptimeRobot): 200 when PostgreSQL answers SELECT 1, 503 if it fails or takes over 2 s.
// Registered before everything else so a check costs one cached query and nothing more.
const db = require('./config/database');
app.get('/health', healthHandler(createHealthCheck({ query: (sql) => db.query(sql) })));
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
// General API limit per IP. Generous, because many Nigerian mobile users share one carrier IP (audit F2);
// the sensitive routes have their own tighter, per-account limits. Payment webhooks are left out of it
// (audit F4: a busy minute from Flutterwave or Paystack must never be refused) and get their own ceiling.
// Express paths ignore case, so the webhook check does too.
const isWebhook = (req) => /^\/webhooks(\/|$)/i.test(req.path);
app.use('/api', rateLimit({ windowMs: 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false, skip: isWebhook }));

app.use('/api/webhooks', rateLimit({ windowMs: 60 * 1000, limit: 3000, standardHeaders: true, legacyHeaders: false }),
  require('./routes/webhookRoutes'));  // signature-verified instead of CSRF
app.use(csrf);
// The email logo is loaded by mail clients from other origins (webmail pages, image proxies); helmet's
// default Cross-Origin-Resource-Policy (same-origin) would block it there.
app.get('/images/brand/email-logo.png', (_req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public')));
// Uploaded logos and icons on the persistent disk (UPLOADS_ROOT, design/DEPLOYMENT.md).
const uploadsStore = require('./middleware/uploads');
if (uploadsStore.uploadsRoot) app.use('/uploads', express.static(uploadsStore.publicUploadsDir));
// Business facts (src/config/site.js) and footer links for every view; no database access.
app.use((req, res, next) => {
  res.locals.site = siteLocals();
  res.locals.footerLinks = footerLinks;
  res.locals.avatarUri = avatarUri;          // views/partials/avatar.ejs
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

app.use(notFound);
app.use(errorHandler);
module.exports = app;

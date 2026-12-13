// Entry point: loads env, validates required secrets, starts HTTP server and scheduled jobs.
require('dotenv').config();

// Fail fast: a missing secret must stop the server, never silently run insecurely.
['DATABASE_URL', 'JWT_SECRET'].forEach((k) => {
  if (!process.env[k]) { console.error(`Missing required env var: ${k}`); process.exit(1); }
});
// PAYMENT_PROVIDER picks the flow for NEW wallet top-ups. Paystack needs its key and the bank for
// dedicated accounts.
const provider = process.env.PAYMENT_PROVIDER || 'flutterwave';
if (!['flutterwave', 'paystack'].includes(provider)) {
  console.error('PAYMENT_PROVIDER must be "flutterwave" or "paystack"');
  process.exit(1);
}
// Flutterwave is needed for Flutterwave top-ups, seat bank transfers (on unless
// SEAT_BANK_TRANSFER_ENABLED=false) and dedicated payout subaccounts. With none of them on (Paystack
// top-ups, wallet-only checkout) it may be left unconfigured: its webhook then refuses everything and any
// call to it fails safely as "not configured".
const flutterwaveNeeded = provider === 'flutterwave' || process.env.SEAT_BANK_TRANSFER_ENABLED !== 'false'
  || process.env.FLW_PAYOUT_SUBACCOUNTS_ENABLED === 'true';
if (flutterwaveNeeded) {
  ['FLW_SECRET_KEY', 'FLW_SECRET_HASH'].forEach((k) => {
    if (!process.env[k]) { console.error(`Missing required env var: ${k} (or set SEAT_BANK_TRANSFER_ENABLED=false with PAYMENT_PROVIDER=paystack)`); process.exit(1); }
  });
}
if (provider === 'paystack') {
  ['PAYSTACK_SECRET_KEY', 'PAYSTACK_DVA_PREFERRED_BANK'].forEach((k) => {
    if (!process.env[k]) { console.error(`Missing required env var for PAYMENT_PROVIDER=paystack: ${k}`); process.exit(1); }
  });
}
// Printing email codes in the terminal is for local development only (src/utils/devCodes.js).
if (process.env.DEV_SHOW_EMAIL_CODES === 'true' && process.env.NODE_ENV === 'production') {
  console.error('DEV_SHOW_EMAIL_CODES must not be true in production');
  process.exit(1);
}
if (process.env.DEV_SHOW_EMAIL_CODES === 'true') console.warn('[dev] DEV_SHOW_EMAIL_CODES is on: email codes that cannot be sent are printed here.');
if (!process.env.APP_URL && !process.env.APP_BASE_URL) {
  console.error('Missing required env var: APP_URL');
  process.exit(1);
}
// Security audit M7: secure cookies and the dev-only switches depend on NODE_ENV, so a public address
// must run in production mode, and production must use HTTPS. Local and private-network addresses
// (localhost, 127.x, 10.x, 192.168.x, 172.16–31.x, *.local) may run in development.
{
  let appUrl;
  try { appUrl = new URL(process.env.APP_URL || process.env.APP_BASE_URL); } catch {
    console.error('APP_URL must be a full URL, like https://splitrush.ng');
    process.exit(1);
  }
  const host = appUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const local = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1'
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (process.env.NODE_ENV !== 'production' && !local) {
    console.error(`APP_URL (${appUrl.origin}) is a public address, so NODE_ENV must be "production" (session cookies are only marked Secure in production).`);
    process.exit(1);
  }
  if (process.env.NODE_ENV === 'production' && appUrl.protocol !== 'https:') {
    console.error('In production APP_URL must start with https://');
    process.exit(1);
  }
}

const app = require('./src/app');
const { pool } = require('./src/config/database');
const { startJobs, stopJobs } = require('./src/jobs');

const port = process.env.PORT || 3000;
const server = app.listen(port, () => console.log(`Server listening on :${port}`));
if (process.env.RUN_JOBS !== 'false') startJobs();

// Graceful shutdown so in-flight transactions finish before the pool closes.
const shutdown = () => { stopJobs(); server.close(async () => { await pool.end(); process.exit(0); }); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

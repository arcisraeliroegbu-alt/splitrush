// Entry point: loads env, validates required secrets, starts HTTP server and scheduled jobs.
require('dotenv').config();

// Fail fast: a missing secret must stop the server, never silently run insecurely.
['DATABASE_URL', 'JWT_SECRET', 'FLW_SECRET_KEY', 'FLW_SECRET_HASH'].forEach((k) => {
  if (!process.env[k]) { console.error(`Missing required env var: ${k}`); process.exit(1); }
});
// PAYMENT_PROVIDER picks the flow for NEW wallet top-ups. Paystack needs its key and the bank for
// dedicated accounts; Flutterwave stays configured either way for older payments and withdrawals.
const provider = process.env.PAYMENT_PROVIDER || 'flutterwave';
if (!['flutterwave', 'paystack'].includes(provider)) {
  console.error('PAYMENT_PROVIDER must be "flutterwave" or "paystack"');
  process.exit(1);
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

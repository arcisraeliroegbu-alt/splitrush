// Entry point: loads env, validates required secrets, starts HTTP server and scheduled jobs.
require('dotenv').config();

// Fail fast: a missing secret must stop the server, never silently run insecurely.
['DATABASE_URL', 'JWT_SECRET', 'FLW_SECRET_KEY', 'FLW_SECRET_HASH'].forEach((k) => {
  if (!process.env[k]) { console.error(`Missing required env var: ${k}`); process.exit(1); }
});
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

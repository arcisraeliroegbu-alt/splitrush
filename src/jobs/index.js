// Scheduler. Each job runs under a Postgres advisory lock so two server instances never run the same job
// at once, and a tick is skipped while the previous one in this process is still running. A failing job
// is logged and reported (design/MONITORING.md) and never stops the server or any other job.
const cron = require('node-cron');
const db = require('../config/database');
const trust = require('../services/trustService');
const monitoring = require('../monitoring');

const jobs = [
  ['expireReservations', '* * * * *', require('./expireReservations')],
  ['invitationDeadlines', '*/5 * * * *', require('./invitationDeadlines')],
  ['expireMemberships', '*/5 * * * *', require('./expireMemberships')],
  ['accessPulse', '0 * * * *', require('./accessPulse')],
  ['autoResolveDisputes', '*/15 * * * *', require('./autoResolveDisputes')],
  ['reconcilePayments', '*/15 * * * *', require('./reconcilePayments')],
  ['reconcileWalletFunding', '*/5 * * * *', require('./reconcileWalletFunding')],
  ['paystackAccounts', '* * * * *', require('./paystackAccounts')],
  ['reconcileRefunds', '*/5 * * * *', require('./reconcileRefunds')],
  ['escalateUnresolved', '*/15 * * * *', require('./escalateUnresolved')],
  ['sendNotificationEmails', '* * * * *', require('./sendNotificationEmails')],
  ['evaluateFundsRelease', '0 * * * *', require('./evaluateFundsRelease')],
  ['payoutAccountSwitch', '*/10 * * * *', require('./payoutAccountSwitch')],   // WITHDRAWALS v2.0 §5
  ['recalculateTiers', '0 3 * * *', { run: () => trust.recalculateAll(db) }],
  // Daily list of payment webhooks that failed or never finished, for admins (8:00 Lagos time).
  ['failedWebhookSummary', '0 8 * * *', require('./failedWebhookSummary'), { timezone: 'Africa/Lagos' }],
];

const SLOW_MS = 60 * 1000;            // a run this long is logged even when it did nothing visible
const running = new Set();            // jobs running in this process right now
const failing = new Map();            // job -> consecutive failures

// Something worth a log line: a positive count, a non-empty list, or an object with a positive count in it.
const didWork = (r) => {
  if (typeof r === 'number') return r > 0;
  if (Array.isArray(r)) return r.length > 0;
  return Boolean(r && typeof r === 'object' && Object.values(r).some((v) => (typeof v === 'number' ? v > 0 : Array.isArray(v) && v.length > 0)));
};

// Returns 'ok' | 'failed' | 'locked' (another instance has it) | 'busy' (still running here).
async function runExclusive(name, fn, { pool = db.pool, log = console } = {}) {
  if (running.has(name)) return 'busy';
  running.add(name);
  const started = Date.now();
  let client;
  try {
    client = await pool.connect();
    // hashtext(name) turns the job name into a lock id; if another instance holds it we skip this tick.
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [name]);
    if (!r.ok) return 'locked';
    let result;
    try { result = await fn(); } finally { await client.query('SELECT pg_advisory_unlock(hashtext($1))', [name]); }
    const ms = Date.now() - started;
    const before = failing.get(name);
    if (before) {
      failing.delete(name);
      log.log(`[job:${name}] recovered after ${before} failed run(s)`);
    }
    if (didWork(result) || ms > SLOW_MS) log.log(`[job:${name}] ok in ${ms} ms${typeof result === 'number' ? ` (${result})` : ''}`);
    return 'ok';
  } catch (e) {
    const count = (failing.get(name) || 0) + 1;
    failing.set(name, count);
    log.error(`[job:${name}] failed (${count} in a row)`, e);           // a failing job must never crash the server
    // One report per job per hour while it keeps failing; the console logs every failure.
    monitoring.captureError(e, { area: 'job', job: name, consecutive_failures: count }, { key: `job:${name}`, ms: monitoring.HOUR });
    return 'failed';
  } finally {
    if (client) client.release();
    running.delete(name);
  }
}

const tasks = [];
exports.startJobs = () => {
  for (const [name, schedule, mod, options] of jobs) tasks.push(cron.schedule(schedule, () => runExclusive(name, mod.run), options));
  console.log(`Started ${tasks.length} scheduled jobs`);
};
exports.stopJobs = () => tasks.forEach((t) => t.stop());
exports.runExclusive = runExclusive;
exports.jobs = jobs;

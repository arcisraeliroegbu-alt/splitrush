// Scheduler. Each job runs under a Postgres advisory lock so two server instances never run the same job at once.
const cron = require('node-cron');
const db = require('../config/database');
const trust = require('../services/trustService');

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
];

async function runExclusive(name, fn) {
  const client = await db.pool.connect();
  try {
    // hashtext(name) turns the job name into a lock id; if another instance holds it we simply skip this tick.
    const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [name]);
    if (!r.ok) return;
    try { await fn(); } finally { await client.query('SELECT pg_advisory_unlock(hashtext($1))', [name]); }
  } catch (e) {
    console.error(`[job:${name}] failed`, e);               // a failing job must never crash the server
  } finally { client.release(); }
}

const tasks = [];
exports.startJobs = () => {
  for (const [name, schedule, mod] of jobs) tasks.push(cron.schedule(schedule, () => runExclusive(name, mod.run)));
  console.log(`Started ${tasks.length} scheduled jobs`);
};
exports.stopJobs = () => tasks.forEach((t) => t.stop());

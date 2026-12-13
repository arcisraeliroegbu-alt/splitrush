// Read-only summary of a database for checking a backup or a restore (design/DEPLOYMENT.md §7, §10).
// Run it against the original and the restored copy and compare: counts, money totals (kobo) and the
// newest timestamps. Prints no names, emails, phone or account numbers.
//   DATABASE_URL=<restored copy> npm run db:verify
require('dotenv').config();
const { describeDatabase, databaseTargetProblems, appEnv } = require('../src/config/environment');

const CHECKS = [
  ['users', `SELECT count(*)::bigint AS n, max(created_at) AS newest FROM users`],
  ['wallets: spending / earnings / pending (kobo)', `SELECT count(*)::bigint AS n, sum(available_balance)::bigint AS spending, sum(earnings_balance)::bigint AS earnings, sum(pending_balance)::bigint AS pending FROM wallets`],
  ['wallet_transactions', `SELECT count(*)::bigint AS n, sum(amount)::bigint AS total, max(created_at) AS newest FROM wallet_transactions`],
  ['financial_ledger', `SELECT count(*)::bigint AS n, sum(amount)::bigint AS total, max(created_at) AS newest FROM financial_ledger`],
  ['payments by status', `SELECT status, count(*)::bigint AS n, sum(amount)::bigint AS total FROM payments GROUP BY status ORDER BY status`],
  ['payments newest', `SELECT max(created_at) AS newest FROM payments`],
  ['memberships by status', `SELECT status, count(*)::bigint AS n FROM memberships GROUP BY status ORDER BY status`],
  ['subscriptions (listings)', `SELECT count(*)::bigint AS n, max(created_at) AS newest FROM subscriptions`],
  ['protected_funds by status (kobo)', `SELECT status, count(*)::bigint AS n, sum(owner_amount)::bigint AS owner_total FROM protected_funds GROUP BY status ORDER BY status`],
  ['wallet_withdrawals by status', `SELECT status, count(*)::bigint AS n, sum(amount)::bigint AS total FROM wallet_withdrawals GROUP BY status ORDER BY status`],
  ['paystack_deposits', `SELECT count(*)::bigint AS n, sum(amount)::bigint AS total, max(created_at) AS newest FROM paystack_deposits`],
  ['refunds by status', `SELECT status, count(*)::bigint AS n, sum(amount)::bigint AS total FROM refunds GROUP BY status ORDER BY status`],
  ['webhook_events newest', `SELECT count(*)::bigint AS n, max(received_at) AS newest FROM webhook_events`],
  ['audit_logs newest', `SELECT count(*)::bigint AS n, max(created_at) AS newest FROM audit_logs`],
  ['schema_migrations', `SELECT count(*)::bigint AS n, max(filename) AS latest FROM schema_migrations`],
  ['environment stamp', `SELECT value AS environment FROM schema_meta WHERE key = 'environment'`],
];

const show = (v) => (v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : v === null ? '-' : String(v));

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set.'); process.exit(1); }
  const problems = databaseTargetProblems();
  if (problems.length) { console.error(problems.join('; ')); process.exit(1); }
  const db = require('../src/config/database');
  console.log(`Database: ${describeDatabase(process.env.DATABASE_URL)} (APP_ENV=${appEnv()})  at ${new Date().toISOString()}\n`);
  try {
    for (const [label, sql] of CHECKS) {
      try {
        const { rows } = await db.query(sql);
        const lines = rows.length ? rows.map((r) => Object.entries(r).map(([k, v]) => `${k}=${show(v)}`).join('  ')) : ['(none)'];
        console.log(`${label}:`);
        lines.forEach((l) => console.log(`  ${l}`));
      } catch (e) {
        console.log(`${label}: not available (${e.code || e.message})`);
      }
    }
  } finally { await db.pool.end().catch(() => {}); }
})();

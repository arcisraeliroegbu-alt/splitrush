// Database commands (design/DEPLOYMENT.md). Each prints which database it is using (host and name only).
//   npm run db:status                        what is applied, what is pending (read-only)
//   npm run db:deploy                        the Render pre-deploy command: an EMPTY database is created from
//                                            schema.sql, a tracked one gets its pending migrations; an untracked
//                                            existing one is refused (run db:baseline by hand first)
//   npm run db:migrate                       apply pending migrations
//   npm run db:baseline                      untracked database: show which migrations are really there (read-only)
//   npm run db:baseline -- --apply           ...and record those as applied
//   npm run db:baseline -- --apply --accept 006_admin_mvp.sql   also record one checked by hand
//   npm run db:setup                         empty database: create it from schema.sql
// Exit code 0 = done, 1 = failed or refused (a deploy stops).
require('dotenv').config();
const { appEnv, describeDatabase, databaseTargetProblems } = require('../src/config/environment');

const [command, ...args] = process.argv.slice(2);
const flag = (name) => args.includes(name);
const accept = args.flatMap((a, i) => (args[i - 1] === '--accept' ? a.split(',') : []));

function fail(message) {
  console.error(`\nFAILED: ${message}`);
  process.exitCode = 1;
}

(async () => {
  if (!['status', 'deploy', 'migrate', 'baseline', 'setup'].includes(command)) {
    console.error('Usage: node scripts/db.js status | deploy | migrate | baseline [--apply] [--accept <file>] | setup');
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) { fail('DATABASE_URL is not set.'); return; }
  let environment;
  try { environment = appEnv(); } catch (e) { fail(e.message); return; }
  const problems = databaseTargetProblems();
  if (problems.length) { fail(problems.join('; ')); return; }
  if (command === 'deploy') {
    // Refuse a misconfigured deploy BEFORE migrating, so the previous version keeps serving (P1-6).
    const config = require('../src/config/productionChecks').productionConfig();
    config.warnings.forEach((w) => console.warn(`Warning: ${w}`));
    if (config.problems.length) { fail(`Settings to fix before this deploy:\n  - ${config.problems.join('\n  - ')}`); return; }
  }

  const db = require('../src/config/database');
  const runner = require('../src/migrations/runner');
  console.log(`Database: ${describeDatabase(process.env.DATABASE_URL)} (APP_ENV=${environment})`);
  try {
    if (command === 'status') {
      const st = await runner.status({ pool: db.pool });
      if (!st.hasApp) console.log('The database is empty: run `npm run db:setup`.');
      else if (!st.tracked) console.log('Migrations are not tracked here yet: run `npm run db:baseline` to check which are applied.');
      console.log(`Database environment stamp: ${st.environment || '(none yet)'}`);
      for (const f of st.files) {
        const when = f.appliedAt ? new Date(f.appliedAt).toISOString().slice(0, 19).replace('T', ' ') : '';
        console.log(`  ${f.state === 'applied' ? 'applied' : 'PENDING'}  ${f.name}  ${when} ${f.appliedBy || ''}${f.changed ? '  (file changed since it was applied!)' : ''}`);
      }
      if (st.unknownRecorded.length) console.log(`Recorded here but missing from db/migrations: ${st.unknownRecorded.join(', ')} (is this code older than the database?)`);
      console.log(st.tracked ? `${st.pending.length} pending.` : '');
    }
    if (command === 'deploy') {
      const st = await runner.status({ pool: db.pool });
      if (!st.hasApp) {
        console.log('Empty database: creating it from schema.sql.');
        await runner.setup({ pool: db.pool, environment });
      }
      const { applied } = await runner.migrate({ pool: db.pool, environment });
      console.log(applied.length ? `\nDone: ${applied.length} migration(s) applied.` : '\nUp to date: nothing to apply.');
    }
    if (command === 'migrate') {
      const { applied } = await runner.migrate({ pool: db.pool, environment });
      console.log(applied.length ? `\nDone: ${applied.length} migration(s) applied.` : '\nUp to date: nothing to apply.');
    }
    if (command === 'baseline') {
      const r = await runner.baseline({ pool: db.pool, environment, apply: flag('--apply'), accept });
      for (const x of r.report) {
        const verdict = accept.includes(x.name) ? 'accepted' : (x.verdict === 'unknown' ? `unknown -> ${x.inferred}` : x.verdict);
        console.log(`  ${verdict.padEnd(18)} ${x.name}${x.dataChanges ? '  (also changes data; that part cannot be checked)' : ''}`);
        if (x.verdict === 'partial' || (x.verdict === 'absent' && x.checks)) {
          for (const k of x.missing) console.log(`      missing: ${k}`);
          for (const k of x.stillThere) console.log(`      should be gone: ${k}`);
        }
      }
      console.log(`\nWould record as applied: ${r.toRecord.length}. Left for db:migrate: ${r.pending.join(', ') || 'none'}.`);
      if (r.blocked.length) console.log(`Needs a person (partly applied): ${r.blocked.join(', ')}`);
      console.log(r.applied ? '\nRecorded. Next: npm run db:migrate' : '\nNothing was changed. Run again with --apply to record.');
    }
    if (command === 'setup') {
      await runner.setup({ pool: db.pool, environment });
      console.log('\nDone. Next: npm run db:status');
    }
  } catch (e) {
    fail(e instanceof runner.MigrationError ? e.message : `${e.code || ''} ${e.message}`.trim());
  } finally {
    await db.pool.end().catch(() => {});
  }
})();

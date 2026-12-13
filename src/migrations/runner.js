// Migration tracking (design/DEPLOYMENT.md). Run through scripts/db.js, never by the app itself:
// on Render the pre-deploy command runs `npm run db:migrate` once per deploy, and a failure cancels it.
//
//   schema_migrations  one row per applied file: name, sha256, when, how (migrate | baseline | schema.sql)
//   schema_meta        'environment' = development | staging | production, stamped on first use; a
//                      production deploy refuses a database stamped for another environment
//
// Files are db/migrations/NNN_name.sql, applied in name order, each in ONE transaction together with its
// schema_migrations row (the file's own BEGIN;/COMMIT; are blanked, keeping error positions). A file that
// must run outside a transaction (CREATE INDEX CONCURRENTLY) starts with the line
// `-- migrate:no-transaction`. A Postgres advisory lock lets only one runner work at a time.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const evidence = require('./evidence');

const DEFAULT_DIR = path.join(__dirname, '..', '..', 'db', 'migrations');
const SCHEMA_FILE = path.join(__dirname, '..', '..', 'db', 'schema.sql');
const LOCK_KEY = 'splitrush:schema_migrations';
const FILE_RE = /^(\d{3,})_[\w.-]+\.sql$/;

const TRACKING_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    filename text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    applied_by text NOT NULL CHECK (applied_by IN ('migrate','baseline','schema.sql')),
    duration_ms integer
  );
  CREATE TABLE IF NOT EXISTS schema_meta (
    key text PRIMARY KEY,
    value text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );`;

class MigrationError extends Error {
  constructor(message, details = {}) { super(message); this.name = 'MigrationError'; Object.assign(this, details); }
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function readMigrations(dir = DEFAULT_DIR) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const bad = files.filter((f) => !FILE_RE.test(f));
  if (bad.length) throw new MigrationError(`Migration files must be named NNN_name.sql: ${bad.join(', ')}`);
  const seen = new Map();
  return files.map((name) => {
    const number = FILE_RE.exec(name)[1];
    if (seen.has(number)) throw new MigrationError(`Two migrations share the number ${number}: ${seen.get(number)} and ${name}`);
    seen.set(number, name);
    const sql = fs.readFileSync(path.join(dir, name), 'utf8');
    return { name, sql, checksum: sha256(sql) };
  });
}

// The SQL to send. Its own outer BEGIN;/COMMIT; become spaces (positions kept for error lines), because
// the runner wraps the file and its tracking row in one transaction.
function prepare(migration) {
  const { sql, name } = migration;
  if (/^\s*--\s*migrate:no-transaction\b/i.test(sql)) return { text: sql, transaction: false };
  const code = evidence.blankNonCode(sql);
  const begin = /^(\s*)BEGIN(\s+(TRANSACTION|WORK))?\s*;/i.exec(code);
  const commit = /COMMIT(\s+(TRANSACTION|WORK))?\s*;(\s*)$/i.exec(code);
  let text = sql;
  const spaces = (n) => ' '.repeat(n);
  if (begin && commit) {
    const b0 = begin[1].length; const b1 = begin[0].length;
    text = text.slice(0, b0) + spaces(b1 - b0) + text.slice(b1);
    const c0 = commit.index; const c1 = commit.index + commit[0].length - commit[3].length;
    text = text.slice(0, c0) + spaces(c1 - c0) + text.slice(c1);
  }
  if (/(^|;)\s*(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK)\b\s*;/i.test(evidence.blankNonCode(text))) {
    throw new MigrationError(`${name} has transaction control inside it. Split it, or mark it -- migrate:no-transaction.`);
  }
  return { text, transaction: true };
}

const lineOf = (text, position) => (position ? text.slice(0, Number(position) - 1).split('\n').length : null);

async function trackingExists(client) {
  const { rows: [r] } = await client.query(`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok`);
  return r.ok;
}
async function appTablesExist(client) {
  const { rows: [r] } = await client.query(`SELECT to_regclass('public.users') IS NOT NULL AS ok`);
  return r.ok;
}
async function appliedRows(client) {
  if (!(await trackingExists(client))) return null;
  const { rows } = await client.query('SELECT filename, checksum, applied_at, applied_by FROM schema_migrations ORDER BY filename');
  return new Map(rows.map((r) => [r.filename, r]));
}
async function storedEnvironment(client) {
  const { rows: [r] } = await client.query(`SELECT to_regclass('public.schema_meta') IS NOT NULL AS ok`);
  if (!r.ok) return null;
  const { rows: [m] } = await client.query(`SELECT value FROM schema_meta WHERE key='environment'`);
  return m ? m.value : null;
}

async function withLock(pool, fn, { waitMs = 60000, log = console } = {}) {
  const client = await pool.connect();
  let locked = false;
  try {
    const until = Date.now() + waitMs;
    let told = false;
    for (;;) {
      const { rows: [r] } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [LOCK_KEY]);
      if (r.ok) { locked = true; break; }
      if (Date.now() > until) throw new MigrationError('Another migration run is still in progress (lock held). Nothing was changed.', { code: 'MIGRATION_LOCKED' });
      if (!told) { log.log('Waiting for another migration run to finish...'); told = true; }
      await new Promise((r2) => setTimeout(r2, 1000));
    }
    return await fn(client);
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_KEY]).catch(() => {});
    client.release();
  }
}

async function ensureTracking(client) { await client.query(TRACKING_SQL); }

// The database must belong to this environment. First use stamps it.
async function checkEnvironment(client, environment, { stamp }) {
  const stored = await storedEnvironment(client);
  if (stored && stored !== environment) {
    throw new MigrationError(`This database belongs to "${stored}", but APP_ENV is "${environment}". Nothing was changed. Check DATABASE_URL.`, { code: 'WRONG_DATABASE' });
  }
  if (!stored && stamp) {
    await client.query(`INSERT INTO schema_meta(key, value) VALUES ('environment', $1) ON CONFLICT (key) DO NOTHING`, [environment]);
  }
}

// ---- Commands ----------------------------------------------------------------------------------------

// Read-only: every file with its recorded state; for an untracked database, the evidence.
async function status({ pool, dir = DEFAULT_DIR } = {}) {
  const migrations = readMigrations(dir);
  const client = await pool.connect();
  try {
    const applied = await appliedRows(client);
    const environment = await storedEnvironment(client);
    const hasApp = await appTablesExist(client);
    const files = migrations.map((m) => {
      const row = applied && applied.get(m.name);
      return {
        name: m.name,
        state: row ? 'applied' : 'pending',
        appliedAt: row ? row.applied_at : null,
        appliedBy: row ? row.applied_by : null,
        changed: Boolean(row && row.checksum !== m.checksum),
      };
    });
    const unknownRecorded = applied ? [...applied.keys()].filter((n) => !migrations.some((m) => m.name === n)) : [];
    return { tracked: Boolean(applied), hasApp, environment, files, pending: files.filter((f) => f.state === 'pending').map((f) => f.name), unknownRecorded };
  } finally { client.release(); }
}

async function migrate({ pool, dir = DEFAULT_DIR, environment, log = console, lockWaitMs, lockTimeout = '15s' } = {}) {
  const migrations = readMigrations(dir);
  const prepared = new Map(migrations.map((m) => [m.name, prepare(m)]));      // refuse bad files before touching anything
  return withLock(pool, async (client) => {
    const applied = await appliedRows(client);
    if (!applied) {                                   // no tracking table yet
      if (!(await appTablesExist(client))) {
        throw new MigrationError('This database is empty. Create it with `npm run db:setup` (schema.sql), not with migrations.', { code: 'EMPTY_DATABASE' });
      }
      throw new MigrationError('This database was set up before migrations were tracked. Run `npm run db:baseline` first (it checks which migrations are really there).', { code: 'NOT_BASELINED' });
    }
    await checkEnvironment(client, environment, { stamp: true });
    const pending = migrations.filter((m) => !applied.has(m.name));
    for (const m of migrations) {
      const row = applied.get(m.name);
      if (row && row.checksum !== m.checksum) log.warn(`warning: ${m.name} changed after it was applied. Applied files must not be edited; add a new migration instead.`);
    }
    const lastApplied = [...applied.keys()].sort().pop();
    const done = [];
    for (const m of pending) {
      if (lastApplied && m.name < lastApplied) log.warn(`warning: ${m.name} is older than ${lastApplied}, which is already applied. Running it now.`);
      const { text, transaction } = prepared.get(m.name);
      const started = Date.now();
      log.log(`Applying ${m.name}${transaction ? '' : ' (no transaction)'} ...`);
      try {
        if (transaction) {
          await client.query('BEGIN');
          await client.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
        }
        await client.query(text);
        await client.query(
          `INSERT INTO schema_migrations(filename, checksum, applied_by, duration_ms) VALUES ($1,$2,'migrate',$3)`,
          [m.name, m.checksum, Date.now() - started]);
        if (transaction) await client.query('COMMIT');
      } catch (e) {
        if (transaction) await client.query('ROLLBACK').catch(() => {});
        const line = lineOf(text, e.position);
        throw new MigrationError(
          `${m.name} failed${line ? ` at line ${line}` : ''}: ${e.message}${e.code === '55P03' ? ' (a table was busy; try again in a quieter moment)' : ''}. `
          + (transaction ? 'It was rolled back: nothing from this file was applied.' : 'It ran outside a transaction: check what it changed before retrying.')
          + (done.length ? ` Already applied in this run: ${done.join(', ')}.` : ''),
          { code: 'MIGRATION_FAILED', migration: m.name, pgCode: e.code, applied: done });
      }
      done.push(m.name);
      log.log(`Applied ${m.name} in ${Date.now() - started} ms`);
    }
    return { applied: done };
  }, { waitMs: lockWaitMs, log });
}

// For a database created before tracking: record only the migrations whose effects are really there.
// dryRun (default) changes nothing. accept: names a person checked by hand (e.g. a 'partial' one).
async function baseline({ pool, dir = DEFAULT_DIR, environment, apply = false, accept = [], log = console, lockWaitMs } = {}) {
  const migrations = readMigrations(dir);
  return withLock(pool, async (client) => {
    const applied = await appliedRows(client);
    if (applied && applied.size) throw new MigrationError('Migrations are already tracked here; use `npm run db:status` and `npm run db:migrate`.', { code: 'ALREADY_TRACKED' });
    if (!(await appTablesExist(client))) throw new MigrationError('This database is empty. Use `npm run db:setup`.', { code: 'EMPTY_DATABASE' });
    const stored = await storedEnvironment(client);
    if (stored && stored !== environment) throw new MigrationError(`This database belongs to "${stored}", but APP_ENV is "${environment}".`, { code: 'WRONG_DATABASE' });

    const report = await evidence.inspect(client, migrations);
    const unknownAccept = accept.filter((n) => !migrations.some((m) => m.name === n));
    if (unknownAccept.length) throw new MigrationError(`--accept names files that don't exist: ${unknownAccept.join(', ')}`);
    // A data-only file (no checkable objects) follows its neighbours: applied if the next checkable one is.
    for (let i = 0; i < report.length; i += 1) {
      if (report[i].verdict !== 'unknown') continue;
      const next = report.slice(i + 1).find((r) => r.verdict !== 'unknown');
      report[i].inferred = next ? next.verdict : 'absent';
    }
    const decision = (r) => (accept.includes(r.name) ? 'present' : (r.verdict === 'unknown' ? r.inferred : r.verdict));
    const blocked = report.filter((r) => decision(r) === 'partial');
    const firstAbsent = report.findIndex((r) => decision(r) === 'absent');
    const presentAfterGap = firstAbsent >= 0 ? report.slice(firstAbsent + 1).filter((r) => decision(r) === 'present') : [];
    const toRecord = report.filter((r) => decision(r) === 'present');
    const result = { report, toRecord: toRecord.map((r) => r.name), pending: report.filter((r) => decision(r) === 'absent').map((r) => r.name), blocked: blocked.map((r) => r.name), presentAfterGap: presentAfterGap.map((r) => r.name), applied: false };
    if (!apply) return result;
    if (blocked.length) throw new MigrationError(`Partly applied, so not recorded automatically: ${blocked.map((r) => r.name).join(', ')}. Check them by hand (db:baseline shows what is missing), then rerun with --accept <file> if they are fine.`, { code: 'BASELINE_PARTIAL', result });
    if (presentAfterGap.length) throw new MigrationError(`${report[firstAbsent].name} looks unapplied but later ones are applied (${presentAfterGap.map((r) => r.name).join(', ')}). Check by hand; use --accept if it was applied.`, { code: 'BASELINE_GAP', result });
    await client.query('BEGIN');
    try {
      await ensureTracking(client);
      await checkEnvironment(client, environment, { stamp: true });
      for (const r of toRecord) {
        const m = migrations.find((x) => x.name === r.name);
        await client.query(`INSERT INTO schema_migrations(filename, checksum, applied_by) VALUES ($1,$2,'baseline')`, [m.name, m.checksum]);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    result.applied = true;
    return result;
  }, { waitMs: lockWaitMs, log });
}

// A brand-new database: schema.sql (the full current schema) and every migration recorded as included.
async function setup({ pool, dir = DEFAULT_DIR, schemaFile = SCHEMA_FILE, environment, log = console, lockWaitMs } = {}) {
  const migrations = readMigrations(dir);
  const schema = fs.readFileSync(schemaFile, 'utf8');
  return withLock(pool, async (client) => {
    if (await appTablesExist(client)) throw new MigrationError('This database already has SplitRush tables. db:setup is only for an empty database.', { code: 'NOT_EMPTY' });
    await client.query('BEGIN');
    try {
      await client.query(schema);
      await ensureTracking(client);
      await checkEnvironment(client, environment, { stamp: true });
      for (const m of migrations) {
        await client.query(`INSERT INTO schema_migrations(filename, checksum, applied_by) VALUES ($1,$2,'schema.sql')`, [m.name, m.checksum]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw new MigrationError(`schema.sql failed${e.position ? ` at line ${lineOf(schema, e.position)}` : ''}: ${e.message}. Nothing was created.`, { code: 'SETUP_FAILED' });
    }
    log.log(`Created the schema and recorded ${migrations.length} migrations as included.`);
    return { recorded: migrations.map((m) => m.name) };
  }, { waitMs: lockWaitMs, log });
}

// For the server at startup: is this database ready for this code? Never changes anything.
async function readiness({ pool, dir = DEFAULT_DIR, environment }) {
  const st = await status({ pool, dir });
  const problems = [];
  if (st.environment && st.environment !== environment) problems.push(`this database belongs to "${st.environment}", not "${environment}"`);
  if (!st.tracked) problems.push('migrations are not tracked here yet (npm run db:baseline, or db:setup for an empty database)');
  else if (st.pending.length) problems.push(`migrations not applied: ${st.pending.join(', ')} (npm run db:migrate)`);
  if (st.tracked && !st.environment) problems.push('the database has no environment stamp yet (npm run db:migrate adds it)');
  return { ...st, problems };
}

module.exports = {
  status, migrate, baseline, setup, readiness, readMigrations, prepare, MigrationError, TRACKING_SQL, DEFAULT_DIR, LOCK_KEY,
};

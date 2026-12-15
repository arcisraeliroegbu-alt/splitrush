// Migration tracking (design/DEPLOYMENT.md): setup, baseline from real evidence, skipping applied files,
// failures rolled back and stopping the run, one runner at a time, the environment stamp, and the CLI's
// exit code. Runs against THROWAWAY databases on the PostgreSQL in DATABASE_URL (skipped without one).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client, Pool } = require('pg');
const runner = require('../src/migrations/runner');
const evidence = require('../src/migrations/evidence');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const created = [];
let available = Boolean(ADMIN_URL);
const quiet = { log() {}, warn() {}, error() {} };

async function admin(sql) {
  const c = new Client({ connectionString: ADMIN_URL });
  await c.connect();
  try { return await c.query(sql); } finally { await c.end(); }
}
async function freshDatabase() {
  const name = `splitrush_mig_${crypto.randomBytes(4).toString('hex')}`;
  await admin(`CREATE DATABASE ${name}`);
  created.push(name);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`;
  return { name, url: u.toString(), pool: new Pool({ connectionString: u.toString(), max: 4 }) };
}
function migrationDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splitrush-mig-'));
  for (const [name, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), sql);
  return dir;
}
const tableExists = async (pool, t) => (await pool.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${t}`])).rows[0].ok;
const recorded = async (pool) => (await pool.query('SELECT filename, applied_by FROM schema_migrations ORDER BY filename')).rows;

test.before(async () => {
  if (!available) return;
  try { await admin('SELECT 1'); } catch { available = false; }
});
test.after(async () => {
  for (const name of created) await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
});
const it = (name, fn) => test(name, async (t) => { if (!available) return t.skip('PostgreSQL not available'); await fn(); });

// ---- Pure parts (no database) --------------------------------------------------------------------------
test("a file's own BEGIN/COMMIT are blanked without moving anything; transaction control inside is refused", () => {
  const sql = '-- note\nBEGIN;\n\nCREATE TABLE x (id int);\n\nCOMMIT;\n';
  const { text, transaction } = runner.prepare({ name: '001_x.sql', sql });
  assert.equal(transaction, true);
  assert.equal(text.length, sql.length, 'positions kept so error lines stay right');
  assert.ok(!/BEGIN|COMMIT/.test(text));
  assert.ok(text.includes('CREATE TABLE x'));
  assert.throws(() => runner.prepare({ name: '002_y.sql', sql: 'BEGIN;\nCREATE TABLE y (id int);\nCOMMIT;\nBEGIN;\nCREATE TABLE z (id int);\nCOMMIT;\n' }), /transaction control/);
  const dollar = 'BEGIN;\nDO $$ BEGIN PERFORM 1; END $$;\nCOMMIT;\n';
  assert.doesNotThrow(() => runner.prepare({ name: '003_z.sql', sql: dollar }), 'BEGIN/END inside a DO block are fine');
  assert.deepEqual(runner.prepare({ name: '004_c.sql', sql: '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY i ON t(c);\n' }).transaction, false);
});

test('migration files must be numbered NNN_name.sql with unique numbers', () => {
  assert.throws(() => runner.readMigrations(migrationDir({ 'add_thing.sql': 'SELECT 1;' })), /NNN_name\.sql/);
  assert.throws(() => runner.readMigrations(migrationDir({ '005_a.sql': 'SELECT 1;', '005_b.sql': 'SELECT 1;' })), /share the number 005/);
});

test('the evidence parser follows creates and later drops', () => {
  const exp = evidence.expectations([
    { name: '001_a.sql', sql: 'BEGIN; CREATE TABLE IF NOT EXISTS a (id int); ALTER TABLE a ADD COLUMN IF NOT EXISTS b int, ADD CONSTRAINT a_b_check CHECK (b > 0); CREATE INDEX a_b_idx ON a(b); COMMIT;' },
    { name: '002_b.sql', sql: "BEGIN; ALTER TABLE a DROP COLUMN IF EXISTS b; -- ALTER TABLE a ADD COLUMN ghost int;\nUPDATE a SET id = 1 WHERE 'ALTER TABLE a ADD COLUMN fake int' <> ''; COMMIT;" },
  ]);
  assert.deepEqual(exp.get('001_a.sql').exists.sort(), ['constraint:a.a_b_check', 'index:a_b_idx', 'table:a']);
  assert.deepEqual(exp.get('002_b.sql').gone, ['column:a.b'], 'comments and strings are ignored');
});

// ---- Against a database --------------------------------------------------------------------------------
it('an empty database is created from schema.sql with every migration recorded, then is up to date', async () => {
  const db = await freshDatabase();
  try {
    await assert.rejects(runner.migrate({ pool: db.pool, environment: 'development', log: quiet }), (e) => e.code === 'EMPTY_DATABASE');
    await runner.setup({ pool: db.pool, environment: 'development', log: quiet });
    const st = await runner.status({ pool: db.pool });
    assert.equal(st.pending.length, 0);
    assert.equal(st.environment, 'development');
    assert.ok(st.files.every((f) => f.appliedBy === 'schema.sql'));
    assert.deepEqual((await runner.migrate({ pool: db.pool, environment: 'development', log: quiet })).applied, []);
    await assert.rejects(runner.setup({ pool: db.pool, environment: 'development', log: quiet }), (e) => e.code === 'NOT_EMPTY');
    const named = await db.pool.query(`SELECT 1 FROM pg_constraint WHERE conname='subscriptions_owner_type_check'`);
    assert.equal(named.rowCount, 1, 'schema.sql names the owner rule like migration 006');
  } finally { await db.pool.end(); }
});

it('baseline records only what is really there; the rest is applied by migrate', async () => {
  const db = await freshDatabase();
  try {
    await db.pool.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
    // Make it look like an older database: 023 never applied, owner rule under the old automatic name.
    await db.pool.query('ALTER TABLE subscriptions DROP COLUMN member_whatsapp_enabled');
    await db.pool.query(`DROP TABLE admin_sessions; ALTER TABLE access_interruptions DROP COLUMN claimed_started_at;
      ALTER TABLE reauth_codes DROP CONSTRAINT reauth_codes_purpose_allowed;
      ALTER TABLE reauth_codes ADD CONSTRAINT reauth_codes_purpose_check CHECK (purpose IN ('payout_account','legal_name','pin_set','pin_reset'))`);
    await db.pool.query('ALTER TABLE subscriptions RENAME CONSTRAINT subscriptions_owner_type_check TO subscriptions_check1');
    await assert.rejects(runner.migrate({ pool: db.pool, environment: 'development', log: quiet }), (e) => e.code === 'NOT_BASELINED');

    const dry = await runner.baseline({ pool: db.pool, environment: 'development', log: quiet });
    assert.equal(dry.applied, false);
    assert.equal(await tableExists(db.pool, 'schema_migrations'), false, 'a dry run changes nothing');
    assert.deepEqual(dry.blocked, ['006_admin_mvp.sql'], 'partly there: needs a person');
    assert.deepEqual(dry.pending, ['023_member_whatsapp.sql', '024_owner_type_check_name.sql', '025_audit_fixes.sql', '026_no_extra_sharer_wait.sql']);
    assert.ok(dry.toRecord.includes('022_revoked_sessions.sql') && !dry.toRecord.includes('023_member_whatsapp.sql'));

    await assert.rejects(runner.baseline({ pool: db.pool, environment: 'development', apply: true, log: quiet }), (e) => e.code === 'BASELINE_PARTIAL');
    assert.equal(await tableExists(db.pool, 'schema_migrations'), false);
    const done = await runner.baseline({ pool: db.pool, environment: 'development', apply: true, accept: ['006_admin_mvp.sql'], log: quiet });
    assert.equal(done.applied, true);
    assert.ok((await recorded(db.pool)).every((r) => r.applied_by === 'baseline'));

    const run = await runner.migrate({ pool: db.pool, environment: 'development', log: quiet });
    assert.deepEqual(run.applied, ['023_member_whatsapp.sql', '024_owner_type_check_name.sql', '025_audit_fixes.sql', '026_no_extra_sharer_wait.sql']);
    const col = await db.pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name='subscriptions' AND column_name='member_whatsapp_enabled'`);
    assert.equal(col.rowCount, 1, '023 really ran');
    const named = await db.pool.query(`SELECT conname FROM pg_constraint WHERE conrelid='subscriptions'::regclass AND conname IN ('subscriptions_check1','subscriptions_owner_type_check')`);
    assert.deepEqual(named.rows.map((r) => r.conname), ['subscriptions_owner_type_check'], '024 renamed the old automatic name');
    assert.equal((await runner.status({ pool: db.pool })).pending.length, 0);
    await assert.rejects(runner.baseline({ pool: db.pool, environment: 'development', log: quiet }), (e) => e.code === 'ALREADY_TRACKED');
  } finally { await db.pool.end(); }
});

it('applied files are skipped, new ones run in order, and a failure rolls back and stops the run', async () => {
  const db = await freshDatabase();
  const schema = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'splitrush-schema-')), 'schema.sql');
  fs.writeFileSync(schema, 'CREATE TABLE users (id int);');
  const files = {
    '001_widgets.sql': 'BEGIN;\nCREATE TABLE widgets (id int);\nCOMMIT;\n',             // not idempotent: a rerun would fail
  };
  const dir = migrationDir(files);
  try {
    await runner.setup({ pool: db.pool, dir, schemaFile: schema, environment: 'staging', log: quiet });
    await db.pool.query('CREATE TABLE widgets (id int)');          // setup only records; schema.sql "contains" it
    fs.writeFileSync(path.join(dir, '002_gadgets.sql'), 'BEGIN;\nCREATE TABLE gadgets (id int);\nCOMMIT;\n');
    fs.writeFileSync(path.join(dir, '003_sprockets.sql'), 'BEGIN;\nCREATE TABLE sprockets (id int);\nCOMMIT;\n');
    assert.deepEqual((await runner.migrate({ pool: db.pool, dir, environment: 'staging', log: quiet })).applied, ['002_gadgets.sql', '003_sprockets.sql']);
    assert.deepEqual((await runner.migrate({ pool: db.pool, dir, environment: 'staging', log: quiet })).applied, [], 'nothing runs twice');

    fs.writeFileSync(path.join(dir, '004_broken.sql'), 'BEGIN;\nCREATE TABLE half (id int);\n\nALTER TABLE nowhere ADD COLUMN x int;\nCOMMIT;\n');
    fs.writeFileSync(path.join(dir, '005_after.sql'), 'BEGIN;\nCREATE TABLE after_broken (id int);\nCOMMIT;\n');
    await assert.rejects(runner.migrate({ pool: db.pool, dir, environment: 'staging', log: quiet }), (e) => {
      assert.equal(e.code, 'MIGRATION_FAILED');
      assert.equal(e.migration, '004_broken.sql');
      assert.match(e.message, /relation "nowhere" does not exist/);
      assert.match(e.message, /rolled back/);
      return true;
    });
    assert.equal(await tableExists(db.pool, 'half'), false, 'nothing from the failed file stays');
    assert.equal(await tableExists(db.pool, 'after_broken'), false, 'later files do not run');
    assert.deepEqual((await runner.status({ pool: db.pool, dir })).pending, ['004_broken.sql', '005_after.sql']);
    assert.deepEqual((await recorded(db.pool)).map((r) => r.filename), ['001_widgets.sql', '002_gadgets.sql', '003_sprockets.sql']);

    fs.writeFileSync(path.join(dir, '004_broken.sql'), 'BEGIN;\nCREATE TABLE half (id int);\nCOMMIT;\n');   // fixed before it was ever applied
    assert.deepEqual((await runner.migrate({ pool: db.pool, dir, environment: 'staging', log: quiet })).applied, ['004_broken.sql', '005_after.sql']);

    await assert.rejects(runner.migrate({ pool: db.pool, dir, environment: 'production', log: quiet }), (e) => e.code === 'WRONG_DATABASE',
      'a production deploy never touches a database stamped for staging');
    const ready = await runner.readiness({ pool: db.pool, dir, environment: 'production' });
    assert.match(ready.problems.join(), /belongs to "staging"/);
  } finally { await db.pool.end(); }
});

it('only one runner works at a time; the second waits and finds nothing left to do', async () => {
  const db = await freshDatabase();
  const schema = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'splitrush-schema-')), 'schema.sql');
  fs.writeFileSync(schema, 'CREATE TABLE users (id int);');
  const dir = migrationDir({});
  try {
    await runner.setup({ pool: db.pool, dir, schemaFile: schema, environment: 'development', log: quiet });
    fs.writeFileSync(path.join(dir, '001_slow.sql'), 'BEGIN;\nSELECT pg_sleep(1);\nCREATE TABLE slow (id int);\nCOMMIT;\n');
    const [a, b] = await Promise.all([
      runner.migrate({ pool: db.pool, dir, environment: 'development', log: quiet }),
      runner.migrate({ pool: db.pool, dir, environment: 'development', log: quiet }),
    ]);
    assert.deepEqual([...a.applied, ...b.applied], ['001_slow.sql'], 'applied exactly once');
    fs.writeFileSync(path.join(dir, '002_slow.sql'), 'BEGIN;\nSELECT pg_sleep(2);\nCOMMIT;\n');
    const holder = runner.migrate({ pool: db.pool, dir, environment: 'development', log: quiet });
    await new Promise((r) => setTimeout(r, 300));
    await assert.rejects(runner.migrate({ pool: db.pool, dir, environment: 'development', log: quiet, lockWaitMs: 500 }), (e) => e.code === 'MIGRATION_LOCKED');
    await holder;
  } finally { await db.pool.end(); }
});

it('the db command exits 1 when it refuses, so a deploy stops; status is read-only and exits 0', async () => {
  const db = await freshDatabase();
  try {
    await db.pool.query('CREATE TABLE users (id int)');
    const run = (cmd) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'db.js'), cmd], {
      cwd: os.tmpdir(), env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATABASE_URL: db.url }, encoding: 'utf8', timeout: 30000,
    });
    const migrate = run('migrate');
    assert.equal(migrate.status, 1);
    assert.match(migrate.stderr, /FAILED: .*db:baseline/);
    // The password must not appear. (A password that is also part of the database name, like CI's old
    // "splitrush", would match the name we do print, so only a password absent from host/name is checked
    // on its own; the credential form "user:password@" is always checked.)
    const u = new URL(db.url);
    const printed = `${migrate.stdout}${migrate.stderr}`;
    if (u.password) {
      assert.ok(!printed.includes(`:${decodeURIComponent(u.password)}@`), 'never prints user:password@');
      if (!`${u.host}${u.pathname}`.includes(decodeURIComponent(u.password))) assert.ok(!printed.includes(decodeURIComponent(u.password)), 'never prints the password');
    }
    const status = run('status');
    assert.equal(status.status, 0);
    assert.match(status.stdout, /not tracked here yet/);
    assert.equal(await tableExists(db.pool, 'schema_migrations'), false);
  } finally { await db.pool.end(); }
});

it('db:deploy (the pre-deploy step) creates an empty database, then only migrates; it refuses an untracked one', async () => {
  const empty = await freshDatabase();
  const untracked = await freshDatabase();
  const run = (cmd, url) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'db.js'), cmd], {
    cwd: os.tmpdir(), env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATABASE_URL: url }, encoding: 'utf8', timeout: 60000,
  });
  try {
    const first = run('deploy', empty.url);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Empty database: creating it from schema\.sql/);
    assert.equal((await runner.status({ pool: empty.pool })).pending.length, 0);
    const second = run('deploy', empty.url);
    assert.equal(second.status, 0);
    assert.match(second.stdout, /Up to date/);
    assert.doesNotMatch(second.stdout, /creating it/);

    await untracked.pool.query('CREATE TABLE users (id int)');
    const refused = run('deploy', untracked.url);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /db:baseline/);
    assert.equal(await tableExists(untracked.pool, 'schema_migrations'), false, 'never baselines by itself');
  } finally { await empty.pool.end(); await untracked.pool.end(); }
});

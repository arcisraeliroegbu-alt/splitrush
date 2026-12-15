// Deployment settings (design/DEPLOYMENT.md): APP_ENV, database SSL, the guard against a deployed server
// using a local database, the server's startup refusals, uploads on a persistent disk, and the /health
// database check against a real, unreachable PostgreSQL. No real deployment and no production database.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Pool } = require('pg');
const envcfg = require('../src/config/environment');

const REMOTE = 'postgres://splitrush:s3cret@dpg-abc123-a.frankfurt-postgres.render.com:5432/splitrush';

test('APP_ENV defaults from NODE_ENV and rejects unknown values', () => {
  assert.equal(envcfg.appEnv({}), 'development');
  assert.equal(envcfg.appEnv({ NODE_ENV: 'production' }), 'production');
  assert.equal(envcfg.appEnv({ NODE_ENV: 'production', APP_ENV: 'staging' }), 'staging');
  assert.throws(() => envcfg.appEnv({ APP_ENV: 'prod' }), /APP_ENV must be one of/);
});

test('staging and production always ask for SSL, and URL ssl settings cannot override it', () => {
  const cfg = envcfg.poolConfig({ NODE_ENV: 'production', DATABASE_URL: `${REMOTE}?sslmode=disable` });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: false });
  assert.ok(!cfg.connectionString.includes('sslmode'), 'the conflicting URL parameter is removed');
  assert.ok(cfg.connectionString.startsWith('postgres://splitrush:s3cret@dpg-abc123-a.'));
  const staging = envcfg.poolConfig({ NODE_ENV: 'production', APP_ENV: 'staging', DATABASE_URL: REMOTE }, { max: 5 });
  assert.deepEqual(staging.ssl, { rejectUnauthorized: false });
  assert.equal(staging.max, 5);
});

test('development leaves SSL to DATABASE_URL; DATABASE_SSL can disable or verify', () => {
  const dev = envcfg.poolConfig({ DATABASE_URL: 'postgres://me@localhost/splitrush' });
  assert.equal(dev.ssl, undefined);
  assert.equal(dev.connectionString, 'postgres://me@localhost/splitrush');
  assert.equal(envcfg.poolConfig({ DATABASE_SSL: 'disable', DATABASE_URL: REMOTE }).ssl, false);
  const verify = envcfg.poolConfig({ DATABASE_SSL: 'verify', DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----', DATABASE_URL: REMOTE });
  assert.equal(verify.ssl.rejectUnauthorized, true);
  assert.match(verify.ssl.ca, /BEGIN CERTIFICATE-----\nabc\n/);
  assert.throws(() => envcfg.poolConfig({ DATABASE_SSL: 'yes', DATABASE_URL: REMOTE }), /DATABASE_SSL must be one of/);
});

test('a deployed server refuses a local database, an unencrypted one, or NODE_ENV other than production', () => {
  assert.deepEqual(envcfg.databaseTargetProblems({ NODE_ENV: 'production', DATABASE_URL: REMOTE }), []);
  assert.match(envcfg.databaseTargetProblems({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@localhost:5432/splitrush' }).join(), /must not use a database on this machine/);
  assert.match(envcfg.databaseTargetProblems({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@127.0.0.1/x' }).join(), /on this machine/);
  assert.match(envcfg.databaseTargetProblems({ NODE_ENV: 'production', DATABASE_SSL: 'disable', DATABASE_URL: REMOTE }).join(), /encrypted/);
  assert.match(envcfg.databaseTargetProblems({ NODE_ENV: 'development', APP_ENV: 'staging', DATABASE_URL: REMOTE }).join(), /NODE_ENV=production/);
  assert.deepEqual(envcfg.databaseTargetProblems({ DATABASE_URL: 'postgres://u:p@localhost/x' }), [], 'local development is fine');
});

test('log lines name the database by host and name only, never the password', () => {
  assert.equal(envcfg.describeDatabase(REMOTE), 'dpg-abc123-a.frankfurt-postgres.render.com:5432/splitrush');
  assert.ok(!envcfg.describeDatabase(REMOTE).includes('s3cret'));
});

function startServer(env) {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: os.tmpdir(),
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, JWT_SECRET: 'x', DEV_SHOW_EMAIL_CODES: 'false', FLW_SECRET_KEY: 'x', FLW_SECRET_HASH: 'x', ...env },
    encoding: 'utf8', timeout: 20000,
  });
  return { code: r.status, output: `${r.stdout}${r.stderr}` };
}

test('the server will not start in production against a local database, and says why without the password', () => {
  const run = startServer({ NODE_ENV: 'production', APP_URL: 'https://splitrush.example', DATABASE_URL: 'postgres://u:topsecret@localhost:5432/splitrush' });
  assert.equal(run.code, 1);
  assert.match(run.output, /APP_ENV=production must not use a database on this machine \(localhost:5432\/splitrush\)/);
  assert.ok(!run.output.includes('topsecret'));
});

test('the server refuses an invalid DATABASE_SSL before connecting', () => {
  const run = startServer({ APP_URL: 'http://localhost:3000', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', DATABASE_SSL: 'maybe' });
  assert.equal(run.code, 1);
  assert.match(run.output, /DATABASE_SSL must be one of/);
});

// ---- Production settings that silently break flows (audit P1-6) ----
const { productionConfig } = require('../src/config/productionChecks');
const GOOD_LIVE = {
  APP_ENV: 'production', NODE_ENV: 'production',
  RESEND_API_KEY: 're_live', EMAIL_FROM: 'SplitRush <hello@splitrush.example>',
  SUBSCRIPTION_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString('base64'),
  PAYOUT_FINGERPRINT_KEY: 'f'.repeat(48),
  PAYMENT_PROVIDER: 'paystack', PAYSTACK_SECRET_KEY: 'sk_live_x', PAYSTACK_WEBHOOK_SIGNING_SECRET: 'whsec_x', PAYSTACK_DVA_PREFERRED_BANK: 'wema-bank',
  SENTRY_DSN: 'https://k@o.ingest.sentry.io/1', SUPPORT_EMAIL: 'help@splitrush.example', TRUST_PROXY_HOPS: '1',
};
const problemsWith = (overrides) => productionConfig({ ...GOOD_LIVE, ...overrides }).problems.join('\n');

test('a complete production configuration has no problems; development is never checked', () => {
  assert.deepEqual(productionConfig(GOOD_LIVE), { problems: [], warnings: [] });
  assert.deepEqual(productionConfig({ NODE_ENV: 'development' }), { problems: [], warnings: [] });
});

test('an unset TRUST_PROXY_HOPS is a warning and an invalid one a problem (audit M-9)', () => {
  assert.match(productionConfig({ ...GOOD_LIVE, TRUST_PROXY_HOPS: '' }).warnings.join(), /TRUST_PROXY_HOPS/);
  assert.match(problemsWith({ TRUST_PROXY_HOPS: 'true' }), /TRUST_PROXY_HOPS/);
});

test('production refuses missing email settings and Resend\'s testing sender', () => {
  assert.match(problemsWith({ RESEND_API_KEY: '' }), /RESEND_API_KEY is not set/);
  assert.match(problemsWith({ EMAIL_FROM: '' }), /EMAIL_FROM is not set/);
  assert.match(problemsWith({ EMAIL_FROM: 'SplitRush <onboarding@resend.dev>', RESEND_TEST_RECIPIENT: 'a@b.c' }), /testing sender/);
  // Staging may use the testing sender, but only with a test recipient.
  const staging = { ...GOOD_LIVE, APP_ENV: 'staging', PAYSTACK_SECRET_KEY: 'sk_test_x', EMAIL_FROM: 'onboarding@resend.dev' };
  assert.match(productionConfig(staging).problems.join(), /RESEND_TEST_RECIPIENT is not set/);
  const ok = productionConfig({ ...staging, RESEND_TEST_RECIPIENT: 'a@b.c' });
  assert.deepEqual(ok.problems, []);
  assert.match(ok.warnings.join(), /only RESEND_TEST_RECIPIENT receives email/);
});

test('both permanent keys must be present and well-formed', () => {
  assert.match(problemsWith({ SUBSCRIPTION_CREDENTIALS_KEY: '' }), /SUBSCRIPTION_CREDENTIALS_KEY must be a base64 32-byte key/);
  assert.match(problemsWith({ SUBSCRIPTION_CREDENTIALS_KEY: Buffer.alloc(16).toString('base64') }), /SUBSCRIPTION_CREDENTIALS_KEY/);
  assert.match(problemsWith({ PAYOUT_FINGERPRINT_KEY: 'short' }), /PAYOUT_FINGERPRINT_KEY must be set/);
  assert.match(problemsWith({ PAYOUT_FINGERPRINT_KEY: 'replace-with-a-long-random-secret' }), /PAYOUT_FINGERPRINT_KEY/); // the .env.example placeholder
});

test('Paystack: live key in production only, webhook signing secret required, no test bank in production', () => {
  assert.match(problemsWith({ PAYSTACK_SECRET_KEY: 'sk_test_x' }), /must be a live key/);
  assert.match(problemsWith({ APP_ENV: 'staging', RESEND_TEST_RECIPIENT: 'a@b.c' }), /LIVE key on staging/);
  assert.match(problemsWith({ PAYSTACK_WEBHOOK_SIGNING_SECRET: '' }), /PAYSTACK_WEBHOOK_SIGNING_SECRET/);
  assert.match(problemsWith({ PAYSTACK_DVA_PREFERRED_BANK: 'test-bank' }), /test-bank/);
  // Not checked while Paystack isn't the provider.
  assert.equal(problemsWith({ PAYMENT_PROVIDER: 'flutterwave', PAYSTACK_SECRET_KEY: '', PAYSTACK_WEBHOOK_SIGNING_SECRET: '' }), '');
});

test('messages name the variable, never its value', () => {
  const secret = 'sk_test_DO_NOT_PRINT';
  const out = JSON.stringify(productionConfig({ ...GOOD_LIVE, PAYSTACK_SECRET_KEY: secret, PAYOUT_FINGERPRINT_KEY: 'tiny-secret' }));
  assert.ok(!out.includes(secret) && !out.includes('tiny-secret'));
});

test('the pre-deploy step refuses a misconfigured production deploy before touching the database', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'db.js'), 'deploy'], {
    cwd: os.tmpdir(),
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...GOOD_LIVE, RESEND_API_KEY: '', DATABASE_URL: REMOTE },
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(r.status, 1);
  assert.match(`${r.stdout}${r.stderr}`, /Settings to fix before this deploy:[\s\S]*RESEND_API_KEY/);
  assert.ok(!`${r.stdout}${r.stderr}`.includes('s3cret'));
});

test('uploads move to UPLOADS_ROOT (the persistent disk) when it is set', () => {
  const script = `const u = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'middleware', 'uploads.js'))});
    console.log(JSON.stringify({ root: u.uploadsRoot, pub: u.publicUploadsDir, ev: u.getPrivateEvidencePath('0b6f2c1e-8f3a-4d2b-9c1e-2a3b4c5d6e7f.pdf') }));`;
  const run = (env) => JSON.parse(spawnSync(process.execPath, ['-e', script], { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...env }, encoding: 'utf8' }).stdout);
  const disk = run({ UPLOADS_ROOT: path.join(os.tmpdir(), 'disk', 'uploads') });
  assert.equal(disk.pub, path.join(os.tmpdir(), 'disk', 'uploads', 'public'));
  assert.equal(disk.ev, path.join(os.tmpdir(), 'disk', 'uploads', 'private', 'listing-evidence', '0b6f2c1e-8f3a-4d2b-9c1e-2a3b4c5d6e7f.pdf'));
  const local = run({});
  assert.equal(local.root, null);
  assert.equal(local.pub, path.join(__dirname, '..', 'public', 'uploads'));
});

// ---- Real PostgreSQL (skipped without one) -----------------------------------------------------------------
test('production settings really ask the server for SSL (a server without SSL refuses them)', async (t) => {
  if (!process.env.DATABASE_URL) return t.skip('no PostgreSQL configured');
  const probe = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  let sslOn;
  try { sslOn = (await probe.query('SHOW ssl')).rows[0].ssl === 'on'; } catch { return t.skip('PostgreSQL not reachable'); } finally { await probe.end(); }
  const pool = new Pool(envcfg.poolConfig({ DATABASE_URL: process.env.DATABASE_URL, DATABASE_SSL: 'require' }, { max: 1 }));
  try {
    if (sslOn) {
      const { rows: [r] } = await pool.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
      assert.equal(r.ssl, true, 'the connection is encrypted');
    } else {
      await assert.rejects(pool.query('SELECT 1'), /does not support SSL/i, 'SSL was requested, so a plain server refuses');
    }
  } finally { await pool.end(); }
});

test('the health check reports an unreachable database as unavailable (real driver, nothing listening)', async () => {
  const { createHealthCheck } = require('../src/utils/healthCheck');
  const pool = new Pool({ connectionString: 'postgres://nobody:pw@127.0.0.1:1/none', max: 1, connectionTimeoutMillis: 1500 });
  try {
    const check = createHealthCheck({ query: (sql) => pool.query(sql), timeoutMs: 3000, log: { log() {}, error() {} } });
    assert.deepEqual(await check(), { ok: false, database: 'unavailable' });
  } finally { await pool.end(); }
});

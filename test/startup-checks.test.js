// server.js refuses to start in unsafe configurations (security audit M7): a public APP_URL outside
// production mode (session cookies would not be Secure), and production without HTTPS. These checks run
// before anything connects to the database.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

function start(env) {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: require('os').tmpdir(),                  // so the developer's own .env is never read
    env: {
      PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DEV_SHOW_EMAIL_CODES: 'false', PAYMENT_PROVIDER: 'flutterwave',
      DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', JWT_SECRET: 'x', FLW_SECRET_KEY: 'x', FLW_SECRET_HASH: 'x', ...env,
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

test('a public APP_URL needs NODE_ENV=production', () => {
  const run = start({ NODE_ENV: 'development', APP_URL: 'https://splitrush.ng' });
  assert.equal(run.code, 1);
  assert.match(run.output, /public address, so NODE_ENV must be "production"/);
});

test('production needs an https APP_URL', () => {
  const run = start({ NODE_ENV: 'production', APP_URL: 'http://splitrush.ng' });
  assert.equal(run.code, 1);
  assert.match(run.output, /must start with https:\/\//);
});

test('an APP_URL that is not a URL is refused', () => {
  const run = start({ NODE_ENV: 'production', APP_URL: 'splitrush' });
  assert.equal(run.code, 1);
  assert.match(run.output, /must be a full URL/);
});

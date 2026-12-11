const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const db = require('../src/config/database');
const emailService = require('../src/services/emailService');
const authController = require('../src/controllers/authController');

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

async function invoke(handler, req) {
  let routeError;
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    render(view, locals) {
      this.view = view;
      this.locals = locals;
      return this;
    },
    set(headers) {
      this.headers = headers;
      return this;
    },
  };
  await handler(req, res, (error) => { routeError = error; });
  if (routeError) throw routeError;
  return res;
}

async function withAuthMocks(overrides, callback) {
  const original = {
    query: db.query,
    withTransaction: db.withTransaction,
    isConfigured: emailService.isConfigured,
    sendVerification: emailService.sendVerification,
    sendPasswordReset: emailService.sendPasswordReset,
    sendWelcome: emailService.sendWelcome,
    appUrl: process.env.APP_URL,
  };
  db.query = overrides.query || original.query;
  db.withTransaction = overrides.withTransaction || original.withTransaction;
  emailService.isConfigured = () => true;
  emailService.sendVerification = overrides.sendVerification || original.sendVerification;
  emailService.sendPasswordReset = overrides.sendPasswordReset || original.sendPasswordReset;
  emailService.sendWelcome = overrides.sendWelcome || original.sendWelcome;
  process.env.APP_URL = 'http://localhost:3000';
  try {
    return await callback();
  } finally {
    db.query = original.query;
    db.withTransaction = original.withTransaction;
    emailService.isConfigured = original.isConfigured;
    emailService.sendVerification = original.sendVerification;
    emailService.sendPasswordReset = original.sendPasswordReset;
    emailService.sendWelcome = original.sendWelcome;
    if (original.appUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = original.appUrl;
  }
}

// New sign-ups verify with a 6-digit code (test/email-verification.test.js). Links sent before that
// change still work once: only the token's hash is stored, and expired or used links are refused.
test('older verification links still verify once while PostgreSQL stores only their hash', async () => {
  const state = {
    hash: null,
    verified: false,
    expires: true,
  };
  let verificationEmail;
  let welcomeCount = 0;

  await withAuthMocks({
    query: async (sql, params) => {
      assert.match(sql, /UPDATE users/);
      assert.match(sql, /email_verification_expires_at = now\(\) \+ interval '24 hours'/);
      state.hash = params[1];
      return {
        rows: [{ email: 'member@example.com', first_name: 'Member', full_name: 'Test Member' }],
        rowCount: 1,
      };
    },
    withTransaction: async (callback) => callback({
      query: async (sql, params) => {
        if (sql.includes('FROM users WHERE email_verification_hash')) {
          if (!state.hash || params[0] !== state.hash) return { rows: [], rowCount: 0 };
          return {
            rows: [{
              id: 'user-id',
              email: 'member@example.com',
              first_name: 'Member',
              full_name: 'Test Member',
              email_verified: state.verified,
              token_is_current: state.expires,
            }],
            rowCount: 1,
          };
        }
        if (sql.includes('SET email_verified = true')) {
          state.verified = true;
          state.hash = null;
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected verification query: ${sql}`);
      },
    }),
    sendVerification: async (to, url, name) => {
      verificationEmail = { to, url, name };
    },
    sendWelcome: async () => {
      welcomeCount += 1;
    },
  }, async () => {
    const token = crypto.randomBytes(32).toString('hex');      // a link emailed before codes replaced them
    state.hash = hashToken(token);
    assert.notEqual(state.hash, token);
    assert.equal(verificationEmail, undefined, 'no new links are sent');

    const verified = await invoke(authController.verifyEmail, { query: { token } });
    assert.equal(verified.view, 'pages/email-verification');
    assert.equal(verified.locals.state, 'verified');
    assert.equal(state.verified, true);
    assert.equal(state.hash, null);
    assert.equal(welcomeCount, 1);

    const replay = await invoke(authController.verifyEmail, { query: { token } });
    assert.equal(replay.locals.state, 'invalid');
    assert.equal(welcomeCount, 1);

    const expiredToken = crypto.randomBytes(32).toString('hex');
    state.hash = hashToken(expiredToken);
    state.verified = false;
    state.expires = false;
    const expired = await invoke(authController.verifyEmail, { query: { token: expiredToken } });
    assert.equal(expired.locals.state, 'expired');
    assert.equal(state.verified, false);
    assert.equal(welcomeCount, 1);
  });
});

test('password reset emails carry a one-time token and successful reset hashes the new password', async () => {
  const state = {
    hash: null,
    used: false,
    expires: true,
    passwordHash: null,
  };
  let resetEmail;

  await withAuthMocks({
    query: async (sql, params) => {
      if (sql.includes('FROM password_reset_tokens')) {              // the link is checked before hashing
        const live = params[0] === state.hash && !state.used && state.expires;
        return { rows: live ? [{ '?column?': 1 }] : [], rowCount: live ? 1 : 0 };
      }
      assert.match(sql, /SELECT id, email, first_name, full_name FROM users/);
      return {
        rows: [{
          id: 'user-id',
          email: 'member@example.com',
          first_name: 'Member',
          full_name: 'Test Member',
        }],
        rowCount: 1,
      };
    },
    withTransaction: async (callback) => callback({
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO password_reset_tokens')) {
          assert.match(sql, /now\(\) \+ interval '30 minutes'/);
          state.hash = params[0];
          state.used = false;
          state.expires = true;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT user_id FROM password_reset_tokens')) {
          if (params[0] !== state.hash || state.used || !state.expires) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [{ user_id: 'user-id' }], rowCount: 1 };
        }
        if (sql.includes('SELECT email, username')) {
          return { rows: [{ email: 'member@example.com', username: 'member' }], rowCount: 1 };
        }
        if (sql.includes('withdrawals_blocked_until')) {               // security cooldown (WITHDRAWALS.md 4B)
          state.cooldown = true;
          return { rows: [{ withdrawals_blocked_until: new Date(Date.now() + 86400000) }], rowCount: 1 };
        }
        if (sql.includes('DELETE FROM login_throttle')) {                 // the owner's sign-in counter starts over
          state.throttleCleared = true;
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('UPDATE email_change_requests SET cancelled_at')) {   // a pending email change is cancelled
          state.emailChangesCancelled = true;
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO notifications')) {
          state.alert = params[2];
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE users SET password_hash')) {
          state.passwordHash = params[0];
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE password_reset_tokens SET used_at')) {
          state.used = true;
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected password-reset query: ${sql}`);
      },
    }),
    sendPasswordReset: async (to, url, name) => {
      resetEmail = { to, url, name };
    },
  }, async () => {
    const requested = await invoke(authController.requestPasswordReset, {
      body: { email: 'member@example.com' },
    });
    assert.equal(requested.statusCode, 202);

    const link = new URL(resetEmail.url);
    const token = link.searchParams.get('token');
    assert.equal(resetEmail.to, 'member@example.com');
    assert.equal(link.pathname, '/reset-password');
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal(state.hash, hashToken(token));
    assert.notEqual(state.hash, token);

    const newPassword = 'a-strong-local-test-password';
    const completed = await invoke(authController.completePasswordReset, {
      body: { token, password: newPassword },
    });
    assert.equal(completed.body.message, 'Password updated. You can now sign in.');
    assert.equal(state.used, true);
    assert.notEqual(state.passwordHash, newPassword);
    assert.equal(await bcrypt.compare(newPassword, state.passwordHash), true);
    assert.equal(state.cooldown, true, 'a password reset starts the withdrawal cooldown');
    assert.match(state.alert, /withdrawals are paused until/);

    await assert.rejects(
      invoke(authController.completePasswordReset, { body: { token, password: newPassword } }),
      (error) => error.status === 400,
    );

    state.used = false;
    state.expires = false;
    await assert.rejects(
      invoke(authController.completePasswordReset, { body: { token, password: newPassword } }),
      (error) => error.status === 400,
    );
  });
});

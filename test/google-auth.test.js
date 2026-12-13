const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/config/database');
const { findOrCreateGoogleUser } = require('../src/services/googleAuthService');
const authController = require('../src/controllers/authController');
const { passport } = require('../src/config/passport');

function mockClient({ linkedUser = null, existingUser = null, createdUser = null }) {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('FROM oauth_accounts')) {
        return { rows: linkedUser ? [linkedUser] : [], rowCount: linkedUser ? 1 : 0 };
      }
      if (sql.includes('FROM users WHERE lower(email)')) {
        return { rows: existingUser ? [existingUser] : [], rowCount: existingUser ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO users(')) {
        return { rows: [createdUser], rowCount: 1 };
      }
      if (sql.includes('RETURNING id, email, role, account_status, token_version')) {
        return { rows: [existingUser], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  return { client, statements };
}

test('links a verified Google email to an existing account; the password is kept only if that email was already verified', async () => {
  const originalTransaction = db.withTransaction;
  const existingUser = {
    id: 'existing-user',
    email: 'person@example.com',
    role: 'user',
    account_status: 'active',
    token_version: 0,
  };
  const { client, statements } = mockClient({ existingUser });
  db.withTransaction = (callback) => callback(client);

  try {
    const user = await findOrCreateGoogleUser({
      subject: 'google-subject',
      email: 'Person@Example.com',
      firstName: 'First',
      lastName: 'Last',
      pictureUrl: 'https://example.com/avatar.png',
    });

    assert.equal(user.id, existingUser.id);
    assert.equal(statements.some(({ sql }) => sql.includes('INSERT INTO users(')), false);
    const update = statements.find(({ sql }) => sql.includes('UPDATE users'));
    assert.ok(update);
    assert.match(update.sql, /email_verified = true/);
    // Real-database behaviour (unverified → password removed + sessions revoked) is covered in
    // test/auth-integration.test.js; here: the password is never replaced with anything else.
    assert.match(update.sql, /password_hash = CASE WHEN email_verified THEN password_hash ELSE NULL END/);
    assert.match(update.sql, /token_version = CASE WHEN email_verified THEN token_version ELSE token_version \+ 1 END/);
    assert.equal(statements.some(({ sql }) => sql.includes('INSERT INTO oauth_accounts')), true);
  } finally {
    db.withTransaction = originalTransaction;
  }
});

test('creates a verified user with Google profile fields and wallet', async () => {
  const originalTransaction = db.withTransaction;
  const createdUser = {
    id: 'new-user',
    email: 'new@example.com',
    role: 'user',
    account_status: 'active',
    token_version: 0,
  };
  const { client, statements } = mockClient({ createdUser });
  db.withTransaction = (callback) => callback(client);

  try {
    const user = await findOrCreateGoogleUser({
      subject: 'new-google-subject',
      email: 'New@Example.com',
      firstName: 'New',
      lastName: 'Member',
      displayName: 'New Member',
      pictureUrl: 'https://example.com/avatar.png',
    });

    assert.equal(user.id, createdUser.id);
    const insert = statements.find(({ sql }) => sql.includes('INSERT INTO users('));
    assert.ok(insert);
    assert.deepEqual(insert.params.slice(0, 6), [
      'new@example.com',
      insert.params[1],
      'New Member',
      'New',
      'Member',
      'https://example.com/avatar.png',
    ]);
    assert.match(insert.params[1], /^new_[a-f0-9]{12}$/);
    assert.match(insert.sql, /'user', true/);
    assert.equal(statements.some(({ sql }) => sql.includes('INSERT INTO wallets')), true);
  } finally {
    db.withTransaction = originalTransaction;
  }
});

test('Google sign-in ignores a join listing that is not a UUID', () => {
  const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL', 'JWT_SECRET'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalAuthenticate = passport.authenticate;
  let destination;
  Object.assign(process.env, {
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_CALLBACK_URL: 'http://localhost:3000/api/auth/google/callback', JWT_SECRET: 'test-jwt-secret',
  });
  passport.authenticate = (_name, _options, callback) => () => callback(null, { id: 'user-id', role: 'user', token_version: 0 });
  try {
    authController.googleCallback(
      { query: {}, session: { googleAuthMode: 'login', googleJoinListing: 'https://evil.example/x', destroy: (cb) => cb(null) } },
      { cookie: () => {}, clearCookie: () => {}, redirect: (path) => { destination = path; } },
      (error) => { if (error) throw error; },
    );
    assert.equal(destination, '/home');
  } finally {
    passport.authenticate = originalAuthenticate;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('Google callback sets a Lax auth cookie before redirecting to the user dashboard', () => {
  const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL', 'JWT_SECRET'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalAuthenticate = passport.authenticate;
  const cookieCalls = [];
  let destination;
  process.env.GOOGLE_CLIENT_ID = 'test-client';
  process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
  process.env.GOOGLE_CALLBACK_URL = 'http://localhost:3000/api/auth/google/callback';
  process.env.JWT_SECRET = 'test-jwt-secret';
  passport.authenticate = (_name, _options, callback) => (_req, _res, _next) => {
    callback(null, { id: 'user-id', role: 'user', token_version: 0 });
  };
  try {
    authController.googleCallback(
      { query: {}, session: { googleAuthMode: 'login', destroy: (callback) => callback(null) } },
      {
        cookie: (...args) => cookieCalls.push(args),
        clearCookie: () => {},
        redirect: (path) => { destination = path; },
      },
      (error) => { if (error) throw error; },
    );
    assert.equal(cookieCalls[0][2].sameSite, 'lax');
    assert.equal(destination, '/home');
  } finally {
    passport.authenticate = originalAuthenticate;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('a brand-new Google account goes straight to Home, never to a wallet setup page (even with Paystack on)', () => {
  const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL', 'JWT_SECRET', 'PAYMENT_PROVIDER', 'PAYSTACK_SECRET_KEY', 'PAYSTACK_DVA_PREFERRED_BANK'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalAuthenticate = passport.authenticate;
  let destination;
  Object.assign(process.env, {
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_CALLBACK_URL: 'http://localhost:3000/api/auth/google/callback', JWT_SECRET: 'test-jwt-secret',
    PAYMENT_PROVIDER: 'paystack', PAYSTACK_SECRET_KEY: 'sk_test_x', PAYSTACK_DVA_PREFERRED_BANK: 'test-bank',
  });
  passport.authenticate = (_name, _options, callback) => () => callback(null, { id: 'user-id', role: 'user', token_version: 0, isNewGoogleAccount: true });
  try {
    authController.googleCallback(
      { query: {}, session: { googleAuthMode: 'signup', destroy: (cb) => cb(null) } },
      { cookie: () => {}, clearCookie: () => {}, redirect: (path) => { destination = path; } },
      (error) => { if (error) throw error; },
    );
    assert.equal(destination, '/home');
  } finally {
    passport.authenticate = originalAuthenticate;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('Google sign-in while joining returns to Explore with that listing\'s details open', async () => {
  const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL', 'JWT_SECRET'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalAuthenticate = passport.authenticate;
  const originalQuery = db.query;
  const listingId = '0e6bab08-674c-4310-8915-5cf129f886c9';
  Object.assign(process.env, {
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_CALLBACK_URL: 'http://localhost:3000/api/auth/google/callback', JWT_SECRET: 'test-jwt-secret',
  });
  passport.authenticate = (_name, _options, callback) => () => callback(null, { id: 'user-id', role: 'user', token_version: 0 });
  db.query = async (sql, params) => (/FROM subscriptions s/.test(sql) && params[0] === listingId ? { rows: [{ id: listingId }] } : { rows: [] });
  try {
    const destination = await new Promise((resolve) => {
      authController.googleCallback(
        { query: {}, session: { googleAuthMode: 'login', googleJoinListing: listingId, destroy: (cb) => cb(null) } },
        { cookie: () => {}, clearCookie: () => {}, redirect: resolve },
        (error) => { if (error) throw error; },
      );
    });
    assert.equal(destination, `/home/explore?listing=${listingId}`);
  } finally {
    passport.authenticate = originalAuthenticate;
    db.query = originalQuery;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

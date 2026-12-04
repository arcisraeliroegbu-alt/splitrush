const crypto = require('crypto');
const session = require('express-session');
const connectPgSimple = require('connect-pg-simple');
const db = require('./database');

const cookieName = 'splitrush.google.oauth';
const cookiePath = '/api/auth/google';

function cookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: cookiePath,
  };
}

function createGoogleOAuthSession() {
  const PgSession = connectPgSimple(session);
  return session({
    name: cookieName,
    store: new PgSession({
      pool: db.pool,
      tableName: 'google_oauth_sessions',
      ttl: 10 * 60,
      pruneSessionInterval: 10 * 60,
    }),
    secret: crypto.createHmac('sha256', process.env.JWT_SECRET)
      .update('splitrush-google-oauth-session')
      .digest('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: {
      ...cookieOptions(),
      maxAge: 10 * 60 * 1000,
    },
  });
}

function clearGoogleOAuthCookie(res) {
  res.clearCookie(cookieName, cookieOptions());
}

module.exports = { createGoogleOAuthSession, clearGoogleOAuthCookie };

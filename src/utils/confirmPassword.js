// Re-authentication for sensitive Settings changes (email, payout account, password): the user's
// CURRENT password, checked with the existing bcrypt hashes. Google-only accounts have no password and
// must add one first through "Forgot password" (owner decision).
const bcrypt = require('./passwordHash');   // bcrypt on worker threads (audit H4)
const db = require('../config/database');
const { AppError } = require('./errors');

const WRONG_PASSWORD = 'The current password you entered is incorrect.';

async function confirmPassword(userId, password, q = db) {
  const { rows: [user] } = await q.query('SELECT password_hash FROM users WHERE id=$1', [userId]);
  if (!user || !user.password_hash) {
    throw new AppError(403, 'Add a password to your account first (use "Email me a link to add a password").', 'NO_PASSWORD');
  }
  const ok = typeof password === 'string' && password.length > 0 && await bcrypt.compare(password, user.password_hash);
  if (!ok) throw new AppError(403, WRONG_PASSWORD, 'WRONG_PASSWORD');
  return user;
}

module.exports = { confirmPassword, WRONG_PASSWORD };

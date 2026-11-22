// Registration, login, logout, profile and email verification.
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');
const { notify } = require('../services/notificationService');

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

exports.register = asyncHandler(async (req, res) => {
  const { email, password, phone, role } = req.body;                 // role limited to joiner|sharer by the schema: nobody self-registers as admin
  const fullName = req.body.fullName || email.split('@')[0];
  const hash = await bcrypt.hash(password, 12);                      // cost factor 12 makes brute-forcing slow
  const verifyToken = crypto.randomBytes(32).toString('hex');
  const user = await db.withTransaction(async (c) => {
    const { rows: [u] } = await c.query(
      `INSERT INTO users(email, full_name, phone, password_hash, role, email_verification_hash) VALUES (lower($1),$2,$3,$4,$5,$6) RETURNING id, email, role`,
      [email, fullName, phone || null, hash, role, sha256(verifyToken)]);   // only the HASH of the token is stored
    if (role === 'sharer') await c.query('INSERT INTO owner_profiles(user_id) VALUES ($1)', [u.id]);
    await c.query('INSERT INTO wallets(user_id, currency) VALUES ($1, \'NGN\') ON CONFLICT (user_id) DO NOTHING', [u.id]);
    await notify(c, u.id, 'verify_email', 'Verify your email address.', { verifyToken }); // replace with a real email send
    return u;
  });
  res.status(201).json({ id: user.id, email: user.email, role: user.role });
});

exports.verifyEmail = asyncHandler(async (req, res) => {
  const r = await db.query(`UPDATE users SET email_verified = true, email_verification_hash = NULL WHERE email_verification_hash = $1`, [sha256(req.query.token)]);
  if (!r.rowCount) throw new AppError(400, 'Invalid or used verification link');
  res.json({ verified: true });
});

exports.login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const { rows: [u] } = await db.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
  // Same error for "no such user" and "wrong password" so attackers can't discover which emails exist.
  const ok = u && (await bcrypt.compare(password, u.password_hash));
  if (!ok) throw new AppError(401, 'Invalid email or password');
  if (u.account_status !== 'active') throw new AppError(403, 'Account is not active');
  const token = jwt.sign({ sub: u.id }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '8h' });
  res.cookie('token', token, {
    httpOnly: true,                                                   // JavaScript cannot read the session cookie (blocks XSS theft)
    secure: process.env.NODE_ENV === 'production',                    // HTTPS only in production
    sameSite: 'strict', maxAge: 8 * 3600 * 1000,
  });
  res.json({ id: u.id, email: u.email, role: u.role, emailVerified: u.email_verified });
});

exports.logout = (req, res) => { res.clearCookie('token'); res.json({ ok: true }); };
exports.me = (req, res) => res.json(req.user);

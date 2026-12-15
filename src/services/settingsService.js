// Settings page (design/SETTINGS.md): profile, email change, notification preference, password and
// "sign out of other devices". The payout account lives in payoutAccountService. The user id always
// comes from the session; nothing here accepts a user id from the request.
const crypto = require('crypto');
const bcrypt = require('../utils/passwordHash');   // bcrypt on worker threads (audit H4)
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { notify } = require('./notificationService');
const emailService = require('./emailService');
const payoutAccounts = require('./payoutAccountService');
const { confirmPassword } = require('../utils/confirmPassword');
const passwordPolicy = require('../utils/passwordPolicy');
const cooldown = require('./securityCooldown');
const reauth = require('./reauthService');
const emailChanges = require('../utils/emailChanges');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const EMAIL_CHANGE_TTL_HOURS = 24;
const appUrl = () => String(process.env.APP_URL || process.env.APP_BASE_URL || '').replace(/\/+$/, '');
const firstName = (u) => u.first_name || String(u.full_name || '').split(/\s+/)[0] || 'there';

// n***@example.com (the old address is told about a change without revealing the whole new one).
function maskEmail(email) {
  const [local, domain] = String(email).split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}
// +234 *** *** 4321
function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return null;
  const country = String(phone).startsWith('+234') ? '+234' : '';
  return `${country} *** *** ${digits.slice(-4)}`.trim();
}

// Everything the Settings page shows. No hashes, tokens, provider ids or full bank numbers.
async function overview(userId) {
  await payoutAccounts.activateDue(userId);                       // a replacement whose 24h have passed takes over
  const [{ rows: [u] }, { rows: [google] }, { rows: [pending] }, payout, payoutChange, { rows: [verified] }, payoutRejected] = await Promise.all([
    db.query(
      `SELECT id, email, username, first_name, last_name, full_name, phone, role, email_verified, created_at,
              email_reminders_enabled, password_hash IS NOT NULL AS has_password, legal_name,
              withdrawals_blocked_until, withdrawals_blocked_until > now() AS cooling
         FROM users WHERE id=$1`, [userId]),
    db.query(`SELECT 1 FROM oauth_accounts WHERE user_id=$1 AND provider='google' LIMIT 1`, [userId]),
    db.query(
      `SELECT new_email, expires_at FROM email_change_requests
        WHERE user_id=$1 AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > now()`, [userId]),
    payoutAccounts.activeAccount(userId),
    payoutAccounts.pendingChange(userId),
    db.query(`SELECT 1 FROM withdrawal_accounts WHERE user_id=$1 AND status='verified' AND is_active LIMIT 1`, [userId]),
    payoutAccounts.lastRejected(userId),
  ]);
  const hasGoogle = Boolean(google);
  const signInMethod = u.has_password && hasGoogle ? 'both' : (hasGoogle ? 'google' : 'password');
  return {
    displayName: u.full_name,
    username: u.username,
    firstName: u.first_name,
    lastName: u.last_name,
    memberSince: u.created_at,
    role: u.role,
    email: u.email,
    emailVerified: u.email_verified,
    pendingEmail: pending ? { newEmail: pending.new_email, expiresAt: pending.expires_at } : null,
    phoneMasked: maskPhone(u.phone),
    hasPassword: u.has_password,
    signInMethod,
    emailReminders: u.email_reminders_enabled,
    payoutAccount: payout,
    payoutChange,
    payoutRejected,
    accountWaitHours: Math.round(C.NEW_ACCOUNT_WAIT_MS / C.HOUR),
    // Legal name (Part 4D): private; editable until a verified payout account exists (W14 = A).
    legalName: u.legal_name,
    legalNameLocked: Boolean(verified),
    confirmMethod: u.has_password ? 'password' : 'email_code',
    withdrawalsPausedUntil: u.cooling ? u.withdrawals_blocked_until : null,
    withdrawalPin: { ...(await require('./pinService').state(userId)), length: C.WITHDRAWAL_PIN_LENGTH, resetPauseHours: Math.round(C.SECURITY_COOLDOWN_MS / C.HOUR) },
    withdrawalsPausedText: u.cooling ? require('../utils/dates').lagosDateTime(u.withdrawals_blocked_until) : null,
  };
}

// ---- Profile: display name only (first/last name and username are fixed) ---------------------------
function cleanDisplayName(value) {
  const name = String(value || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 50) throw new AppError(422, 'Your display name must be 2 to 50 characters.', 'NAME_INVALID');
  if (!/^[\p{L}][\p{L} .'’-]*$/u.test(name)) {
    throw new AppError(422, 'Use letters, spaces, hyphens, apostrophes and full stops only.', 'NAME_INVALID');
  }
  if (/(https?:|www\.|\.(com|net|org|ng|io)\b)/i.test(name)) throw new AppError(422, "Your display name can't be a link.", 'NAME_INVALID');
  return name;
}

async function updateProfile(userId, { displayName }) {
  const name = cleanDisplayName(displayName);
  await db.withTransaction(async (c) => {
    await c.query('UPDATE users SET full_name=$2, updated_at=now() WHERE id=$1', [userId, name]);
    await audit(c, { userId, action: 'settings.profile.updated', entityType: 'user', entityId: userId, details: { field: 'display_name' } });
  });
  return { displayName: name, message: 'Your profile has been updated.' };
}

// ---- Email change ----------------------------------------------------------------------------------
// 1) new address + current password; 2) a single-use 24h link (only its hash is stored) goes to the NEW
// address and an alert to the CURRENT one; 3) the current email keeps working until the link is used.
async function startEmailChange(userId, { newEmail, password }) {
  if (!emailService.isConfigured() || !appUrl()) {
    throw new AppError(503, 'Email changes are unavailable right now. Please contact support.', 'EMAIL_UNAVAILABLE');
  }
  const { password_hash: confirmedHash } = await confirmPassword(userId, password);
  const email = String(newEmail).trim().toLowerCase();
  const token = crypto.randomBytes(32).toString('hex');
  const user = await db.withTransaction(async (c) => {
    const { rows: [u] } = await c.query('SELECT id, email, first_name, full_name, password_hash FROM users WHERE id=$1 FOR UPDATE', [userId]);
    // The password was changed or reset while this request was running: what was confirmed no longer counts.
    if (u.password_hash !== confirmedHash) throw new AppError(401, 'Invalid or expired session');
    if (u.email.toLowerCase() === email) throw new AppError(422, 'This is already your email address.', 'SAME_EMAIL');
    const { rows: [taken] } = await c.query('SELECT 1 FROM users WHERE lower(email)=$1', [email]);
    if (taken) throw new AppError(409, 'An account with this email already exists.', 'EMAIL_IN_USE');
    await emailChanges.cancelPending(c, userId);
    await c.query(
      `INSERT INTO email_change_requests(user_id, new_email, token_hash, expires_at)
       VALUES ($1,$2,$3, now() + make_interval(hours => $4))`, [userId, email, sha256(token), EMAIL_CHANGE_TTL_HOURS]);
    await audit(c, { userId, action: 'settings.email_change.requested', entityType: 'user', entityId: userId, details: { new_email: maskEmail(email) } });
    await notify(c, userId, 'security_alert',
      `A request was made to change your SplitRush email to ${maskEmail(email)}. If this wasn't you, secure your account and contact support.`,
      {}, { email: false });
    return u;
  });
  const url = new URL('/verify-email-change', appUrl());
  url.searchParams.set('token', token);
  try {
    await emailService.sendEmailChange(email, url.toString(), firstName(user));
  } catch (error) {
    await db.query('UPDATE email_change_requests SET cancelled_at=now() WHERE token_hash=$1', [sha256(token)]);
    console.error('Email change delivery failed:', error.message);
    throw new AppError(503, 'We could not send the verification email. Please try again later.', 'EMAIL_SEND_FAILED');
  }
  // The alert to the current address is best-effort: the change still needs the link.
  emailService.sendSecurityAlert(user.email, firstName(user),
    `A request was made to change your SplitRush email to ${maskEmail(email)}.`, `${appUrl()}/contact?category=account_security`)
    .catch((error) => console.error('Email change alert failed:', error.message));
  return { message: "We've sent a verification link to your new email address. Your current email stays active until you confirm." };
}

async function cancelEmailChange(userId) {
  const { rowCount } = await db.query(
    'UPDATE email_change_requests SET cancelled_at=now() WHERE user_id=$1 AND used_at IS NULL AND cancelled_at IS NULL', [userId]);
  if (rowCount) await audit(db, { userId, action: 'settings.email_change.cancelled', entityType: 'user', entityId: userId });
  return { message: 'Email change cancelled.' };
}

// The link from the new address. Swaps the email in one transaction (uniqueness re-checked), marks it
// verified, and tells both addresses. Locks the user BEFORE the request, the same order as everything
// that cancels requests (utils/emailChanges), so a password reset and the link can't deadlock or race.
async function completeEmailChange(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) return { state: 'invalid' };
  let result;
  try {
    result = await db.withTransaction(async (c) => {
      const { rows: [owner] } = await c.query('SELECT user_id FROM email_change_requests WHERE token_hash=$1', [sha256(token)]);
      if (!owner) return { state: 'invalid' };
      const { rows: [u] } = await c.query('SELECT id, email, first_name, full_name, account_status FROM users WHERE id=$1 FOR UPDATE', [owner.user_id]);
      const { rows: [r] } = await c.query(
        `SELECT r.*, r.expires_at > now() AS current FROM email_change_requests r WHERE token_hash=$1 FOR UPDATE`, [sha256(token)]);
      if (!r || r.used_at || r.cancelled_at || u.account_status !== 'active') return { state: 'invalid' };
      if (!r.current) return { state: 'expired' };
      const { rows: [taken] } = await c.query('SELECT 1 FROM users WHERE lower(email)=lower($1) AND id<>$2', [r.new_email, u.id]);
      if (taken) {
        await c.query('UPDATE email_change_requests SET cancelled_at=now() WHERE id=$1', [r.id]);
        return { state: 'taken' };
      }
      await c.query(
        `UPDATE users SET email=$2, email_verified=true, email_verification_hash=NULL, email_verification_expires_at=NULL,
                token_version=token_version+1, credentials_changed_at=now(), updated_at=now() WHERE id=$1`, [u.id, r.new_email]);
      // Every session ends (sign in again with the new address) and reset links sent to the OLD address
      // stop working (security audit M2).
      await c.query('UPDATE password_reset_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [u.id]);
      // The Google login linked under the OLD address stops opening this account (audit M-5; owner decision
      // 2026-12-15). The member has a password (an email change needs one); Continue with Google using the
      // new address links it again.
      const { rowCount: googleUnlinked } = await c.query(`DELETE FROM oauth_accounts WHERE user_id=$1 AND provider='google'`, [u.id]);
      const pausedUntil = await cooldown.start(c, u.id);
      await c.query('UPDATE email_change_requests SET used_at=now() WHERE id=$1', [r.id]);
      await audit(c, { userId: u.id, action: 'settings.email_change.completed', entityType: 'user', entityId: u.id,
        details: { from: maskEmail(u.email), to: maskEmail(r.new_email), googleUnlinked: googleUnlinked > 0 } });
      // Bell + email to the NEW address (the job reads the current email).
      await notify(c, u.id, 'security_alert', `Your SplitRush email was changed to ${maskEmail(r.new_email)}. ${googleUnlinked ? 'Google sign-in with the old address no longer works. ' : ''}${cooldown.pauseText(pausedUntil)} If this wasn't you, contact support immediately.`);
      return { state: 'changed', oldEmail: u.email, newEmail: r.new_email, name: firstName(u) };
    });
  } catch (error) {
    if (error.code === '23505') return { state: 'taken' };
    throw error;
  }
  if (result.state === 'changed' && emailService.isConfigured()) {
    emailService.sendSecurityAlert(result.oldEmail, result.name,
      `Your SplitRush email was changed to ${maskEmail(result.newEmail)}. This address will no longer be used for your account.`,
      `${appUrl()}/contact?category=account_security`)
      .catch((error) => console.error('Email change alert failed:', error.message));
  }
  return { state: result.state };
}

// ---- Notifications (one optional-email switch, S8) ----------------------------------------------------
async function setEmailReminders(userId, enabled) {
  await db.withTransaction(async (c) => {
    await c.query('UPDATE users SET email_reminders_enabled=$2, updated_at=now() WHERE id=$1', [userId, enabled]);
    await audit(c, { userId, action: 'settings.notifications.updated', entityType: 'user', entityId: userId, details: { email_reminders: enabled } });
  });
  return { emailReminders: enabled, message: enabled ? 'Email reminders are on.' : 'Email reminders are off. Important emails are still sent.' };
}

// ---- Password ----------------------------------------------------------------------------------------
// Current password required; S9 rule; must differ from the current one. Every session is invalidated
// (token_version) and the caller issues a fresh cookie for this device only.
async function changePassword(userId, { currentPassword, newPassword }) {
  const { password_hash: currentHash } = await confirmPassword(userId, currentPassword);
  const { rows: [u] } = await db.query('SELECT email, username, first_name, last_name, phone FROM users WHERE id=$1', [userId]);
  const problem = passwordPolicy.accountProblem(newPassword, u);
  if (problem) throw new AppError(422, problem, 'PASSWORD_INVALID');
  if (await bcrypt.compare(newPassword, currentHash)) {
    throw new AppError(422, 'Your new password must be different from your current one.', 'PASSWORD_UNCHANGED');
  }
  const hash = await bcrypt.hash(newPassword, 12);
  return db.withTransaction(async (c) => {
    const { rows: [updated] } = await c.query(
      `UPDATE users SET password_hash=$2, token_version=token_version+1, credentials_changed_at=now(), updated_at=now()
        WHERE id=$1 RETURNING id, token_version`, [userId, hash]);
    await emailChanges.cancelPending(c, userId);
    await c.query('UPDATE password_reset_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [userId]);
    const pausedUntil = await cooldown.start(c, userId);
    await audit(c, { userId, action: 'settings.password.changed', entityType: 'user', entityId: userId });
    await notify(c, userId, 'security_alert',
      `Your SplitRush password was changed and your other devices were signed out. ${cooldown.pauseText(pausedUntil)} If this wasn't you, contact support immediately.`);
    return updated;
  });
}

// ---- Legal name (design/WITHDRAWALS.md Part 4D, W14 = A) ---------------------------------------------
// First set (it was empty): no confirmation, no cooldown, audited. Later changes: "Confirm it's you"
// (a legal_name grant), audited, security alert, and the 24h withdrawal cooldown. Read-only once the
// user has an active verified payout account. Never shown publicly; the display name is untouched.
async function setLegalName(userId, value, grantToken) {
  const name = payoutAccounts.cleanLegalName(value);
  return db.withTransaction(async (c) => {
    const { rows: [u] } = await c.query('SELECT legal_name FROM users WHERE id=$1 FOR UPDATE', [userId]);
    const { rows: [verified] } = await c.query(
      `SELECT 1 FROM withdrawal_accounts WHERE user_id=$1 AND status='verified' AND is_active LIMIT 1`, [userId]);
    if (u.legal_name && verified) throw new AppError(409, 'To change your legal name, contact support.', 'LEGAL_NAME_LOCKED');
    if (u.legal_name && u.legal_name === name) throw new AppError(422, 'This is already your legal name.', 'LEGAL_NAME_UNCHANGED');
    if (!u.legal_name) {
      await c.query('UPDATE users SET legal_name=$2, legal_name_updated_at=now(), updated_at=now() WHERE id=$1', [userId, name]);
      await audit(c, { userId, action: 'settings.legal_name.set', entityType: 'user', entityId: userId, details: { first_set: true } });
      return { legalName: name, firstSet: true, message: 'Your legal name has been saved.' };
    }
    await reauth.consume(c, userId, 'legal_name', grantToken);
    await c.query('UPDATE users SET legal_name=$2, legal_name_updated_at=now(), updated_at=now() WHERE id=$1', [userId, name]);
    const pausedUntil = await cooldown.start(c, userId);
    await audit(c, { userId, action: 'settings.legal_name.changed', entityType: 'user', entityId: userId, details: { first_set: false } });
    await notify(c, userId, 'security_alert',
      `The legal name on your SplitRush account was changed. ${cooldown.pauseText(pausedUntil)} If this wasn't you, contact support immediately.`);
    return { legalName: name, firstSet: false, message: `Your legal name has been updated. ${cooldown.pauseText(pausedUntil)}` };
  });
}

// ---- Sign out of other devices ------------------------------------------------------------------------
// Sessions are signed cookies checked against users.token_version on every request, so raising it ends
// every session at once; the caller re-issues this device's cookie.
async function revokeOtherSessions(userId) {
  return db.withTransaction(async (c) => {
    const { rows: [updated] } = await c.query(
      'UPDATE users SET token_version=token_version+1, updated_at=now() WHERE id=$1 RETURNING id, token_version', [userId]);
    await emailChanges.cancelPending(c, userId);
    await audit(c, { userId, action: 'settings.sessions.revoked_others', entityType: 'user', entityId: userId });
    await notify(c, userId, 'security_alert',
      "You signed out of SplitRush on all your other devices. If this wasn't you, change your password and contact support.");
    return updated;
  });
}

module.exports = {
  EMAIL_CHANGE_TTL_HOURS, setLegalName, overview, maskEmail, maskPhone, cleanDisplayName, updateProfile, startEmailChange, cancelEmailChange, completeEmailChange,
  setEmailReminders, changePassword, revokeOtherSessions,
};

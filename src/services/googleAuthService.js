const crypto = require('crypto');
const db = require('../config/database');
const emailChanges = require('../utils/emailChanges');

function googlePictureUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

async function findOrCreateGoogleUser(profile) {
  const email = profile.email.trim().toLowerCase();
  const pictureUrl = googlePictureUrl(profile.pictureUrl);

  return db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`google-email:${email}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`google-sub:${profile.subject}`]);

    const linked = await client.query(
      `SELECT u.id, u.email, u.role, u.account_status, u.token_version
         FROM oauth_accounts oa JOIN users u ON u.id = oa.user_id
        WHERE oa.provider = 'google' AND oa.provider_user_id = $1
        FOR UPDATE OF u`,
      [profile.subject],
    );
    if (linked.rowCount) {
      const { rows: [user] } = linked;
      await client.query(
        `UPDATE users
            SET email_verified = CASE WHEN lower(email) = $5 THEN true ELSE email_verified END,
                email_verification_hash = CASE WHEN lower(email) = $5 THEN NULL ELSE email_verification_hash END,
                email_verification_expires_at = CASE WHEN lower(email) = $5 THEN NULL ELSE email_verification_expires_at END,
                first_name = COALESCE(NULLIF(first_name, ''), $2),
                last_name = COALESCE(NULLIF(last_name, ''), $3),
                profile_picture_url = COALESCE($4, profile_picture_url),
                updated_at = now()
          WHERE id = $1`,
        [user.id, profile.firstName || null, profile.lastName || null, pictureUrl, email],
      );
      await client.query('INSERT INTO owner_profiles(user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
      return user;
    }

    const existing = await client.query(
      `SELECT id, email, role, account_status, token_version, email_verified
         FROM users WHERE lower(email) = $1 FOR UPDATE`,
      [email],
    );
    let user;

    if (existing.rowCount) {
      [user] = existing.rows;
      if (user.account_status !== 'active') return user;

      // Google proves this person owns the email. If the account's email was NEVER verified, whoever
      // created it (and set its password) may not be them: someone can sign up with another person's
      // email first and wait. So the unproven password is removed and every existing session is
      // signed out (token_version + 1); the owner can add a password later with "Forgot password".
      // An account whose email was already verified keeps its password and sessions.
      // (In SET, email_verified/token_version/password_hash refer to the values BEFORE this update.)
      const { rows: [updated] } = await client.query(
        `UPDATE users
            SET email_verified = true, email_verification_hash = NULL,
                email_verification_expires_at = NULL,
                password_hash = CASE WHEN email_verified THEN password_hash ELSE NULL END,
                token_version = CASE WHEN email_verified THEN token_version ELSE token_version + 1 END,
                first_name = COALESCE(NULLIF(first_name, ''), $2),
                last_name = COALESCE(NULLIF(last_name, ''), $3),
                profile_picture_url = COALESCE($4, profile_picture_url),
                updated_at = now()
          WHERE id = $1
          RETURNING id, email, role, account_status, token_version`,
        [user.id, profile.firstName || null, profile.lastName || null, pictureUrl],
      );
      if (!user.email_verified) {
        await emailChanges.cancelPending(client, user.id);   // started by whoever signed up first
        await client.query(
          `INSERT INTO audit_logs(user_id, action, entity_type, entity_id, details)
           VALUES ($1, 'auth.google_claimed_unverified_account', 'user', $2, $3)`,
          [user.id, String(user.id), JSON.stringify({ passwordRemoved: true, sessionsRevoked: true })]);
      }
      user = updated;
    } else {
      const base = (email.split('@')[0] || 'member')
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '')
        .slice(0, 15) || 'member';
      const username = `${base}_${crypto.randomBytes(6).toString('hex')}`;
      const fullName = [profile.firstName, profile.lastName].filter(Boolean).join(' ')
        || profile.displayName
        || email.split('@')[0];
      const { rows: [created] } = await client.query(
        `INSERT INTO users(email, username, full_name, first_name, last_name, profile_picture_url,
                           password_hash, role, email_verified)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, 'user', true)
         RETURNING id, email, role, account_status, token_version`,
        [email, username, fullName, profile.firstName || null, profile.lastName || null, pictureUrl],
      );
      user = { ...created, isNewGoogleAccount: true };
      await client.query(
        "INSERT INTO wallets(user_id, currency) VALUES ($1, 'NGN') ON CONFLICT (user_id) DO NOTHING",
        [user.id],
      );
    }

    await client.query('INSERT INTO owner_profiles(user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
    await client.query(
      "INSERT INTO oauth_accounts(user_id, provider, provider_user_id) VALUES ($1, 'google', $2)",
      [user.id, profile.subject],
    );
    return user;
  });
}

module.exports = { findOrCreateGoogleUser };

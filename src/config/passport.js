const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { findOrCreateGoogleUser } = require('../services/googleAuthService');
const emailService = require('../services/emailService');

let strategyConfigured = false;

function configureGoogleStrategy() {
  if (strategyConfigured) return true;
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_CALLBACK_URL) return false;

  const callbackUrl = new URL(GOOGLE_CALLBACK_URL);
  if (!['http:', 'https:'].includes(callbackUrl.protocol)
      || callbackUrl.pathname !== '/api/auth/google/callback'
      || callbackUrl.search
      || callbackUrl.hash
      || (process.env.NODE_ENV === 'production' && callbackUrl.protocol !== 'https:')) {
    throw new Error('GOOGLE_CALLBACK_URL must be an absolute callback URL ending in /api/auth/google/callback; production requires HTTPS.');
  }

  passport.use('google', new GoogleStrategy({
    clientID: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    callbackURL: callbackUrl.toString(),
    userProfileURL: 'https://openidconnect.googleapis.com/v1/userinfo',
    state: true,
    pkce: 'S256',
  }, async (accessToken, refreshToken, profile, done) => {
    try {
      const verifiedEmail = (profile.emails || []).find((entry) => entry.verified === true);
      if (!profile.id || !verifiedEmail || typeof verifiedEmail.value !== 'string') {
        return done(null, false, { code: 'google_failed' });
      }

      const user = await findOrCreateGoogleUser({
        subject: profile.id,
        email: verifiedEmail.value,
        firstName: profile.name && profile.name.givenName,
        lastName: profile.name && profile.name.familyName,
        displayName: profile.displayName,
        pictureUrl: profile.photos && profile.photos[0] && profile.photos[0].value,
      });
      if (user.account_status !== 'active') {
        return done(null, false, { code: 'google_account_inactive' });
      }
      if (user.isNewGoogleAccount) {
        const appUrl = process.env.APP_URL || process.env.APP_BASE_URL;
        if (!appUrl) {
          console.warn('APP_URL is not configured; welcome email was not sent.');
        } else if (!emailService.isConfigured()) {
          console.warn('Resend email delivery is not configured; welcome email was not sent.');
        } else {
          const name = user.first_name || (profile.name && profile.name.givenName) || 'there';
          try {
            await emailService.sendWelcome(user.email, name, new URL('/home', appUrl).toString());
          } catch (error) {
            console.error('Welcome email delivery failed:', error);
          }
        }
      }
      return done(null, user);
    } catch (error) {
      return done(error);
    }
  }));
  strategyConfigured = true;
  return true;
}

module.exports = { passport, configureGoogleStrategy };

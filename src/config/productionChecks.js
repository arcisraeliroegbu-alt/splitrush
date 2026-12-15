// Settings that don't stop the server but quietly break flows on staging/production (audit P1-6;
// design/DEPLOYMENT.md §2). Checked by `npm run config:check`, by the pre-deploy step (`db:deploy`,
// before any migration) and at server start: on staging/production any problem stops the deploy, so
// the previous version keeps serving. Messages name variables, never their values.
const { appEnv } = require('./environment');

const base64Key32 = (v) => { try { return Buffer.from(String(v || '').trim(), 'base64').length === 32; } catch { return false; } };
const senderAddress = (from) => (String(from).match(/<([^<>]+)>/) || [null, String(from)])[1].trim().toLowerCase();

// Returns { problems: [...], warnings: [...] }. Development is never checked (local defaults are fine).
function productionConfig(env = process.env) {
  const problems = [];
  const warnings = [];
  const target = appEnv(env);
  if (target === 'development') return { problems, warnings };
  const live = target === 'production';

  // Email: password sign-ups can't be used until the emailed code arrives.
  if (!String(env.RESEND_API_KEY || '').trim()) problems.push('RESEND_API_KEY is not set: sign-up codes, password resets and notifications cannot be emailed.');
  if (!String(env.EMAIL_FROM || '').trim()) problems.push('EMAIL_FROM is not set (e.g. "SplitRush <hello@your-domain>", on a domain verified in Resend).');
  else if (senderAddress(env.EMAIL_FROM).endsWith('@resend.dev')) {
    if (live) problems.push('EMAIL_FROM uses Resend\'s testing sender (@resend.dev), which only delivers to one test address: verify your domain in Resend and send from it.');
    else if (!String(env.RESEND_TEST_RECIPIENT || '').trim()) problems.push('EMAIL_FROM uses @resend.dev but RESEND_TEST_RECIPIENT is not set: no email would be sent.');
    else warnings.push('EMAIL_FROM uses Resend\'s testing sender: only RESEND_TEST_RECIPIENT receives email on this environment.');
  }

  // Keys that must be set once and kept forever.
  if (!base64Key32(env.SUBSCRIPTION_CREDENTIALS_KEY)) problems.push('SUBSCRIPTION_CREDENTIALS_KEY must be a base64 32-byte key: without it no Password/Invite-link offer can take members, and with a different one saved login details and bank numbers can\'t be read.');
  const fingerprintKey = String(env.PAYOUT_FINGERPRINT_KEY || '');
  if (fingerprintKey.length < 32 || /replace|change-?me|example/i.test(fingerprintKey)) problems.push('PAYOUT_FINGERPRINT_KEY must be set (32+ characters): without it nobody can add a payout account. It must never change once used.');

  // Paystack wallet top-ups.
  if ((env.PAYMENT_PROVIDER || 'flutterwave') === 'paystack') {
    const key = String(env.PAYSTACK_SECRET_KEY || '');
    if (live && !key.startsWith('sk_live_')) problems.push('PAYSTACK_SECRET_KEY must be a live key (sk_live_...) in production.');
    if (!live && key.startsWith('sk_live_')) problems.push(`PAYSTACK_SECRET_KEY is a LIVE key on ${target}: use a test key (sk_test_...).`);
    if (!String(env.PAYSTACK_WEBHOOK_SIGNING_SECRET || '').startsWith('whsec_')) {
      problems.push('PAYSTACK_WEBHOOK_SIGNING_SECRET (whsec_...) is not set: Paystack webhooks signed the current way are all refused, so deposits arrive only through the slower polling job.');
    }
    if (live && String(env.PAYSTACK_DVA_PREFERRED_BANK || '').trim() === 'test-bank') problems.push('PAYSTACK_DVA_PREFERRED_BANK is "test-bank" in production: use the provider slug from Paystack.');
  }

  try { require('./environment').trustProxyHops(env); } catch (error) { problems.push(`${error.message}.`); }
  if (!String(env.TRUST_PROXY_HOPS || '').trim()) warnings.push('TRUST_PROXY_HOPS is not set (using 1): check it with /api/admin/client-ip, or sign-in limits may treat all visitors as one (design/DEPLOYMENT.md).');
  if (live && env.DEV_SHOW_EMAIL_CODES === 'true') problems.push('DEV_SHOW_EMAIL_CODES must be false in production.');
  if (!String(env.SENTRY_DSN || '').trim()) warnings.push('SENTRY_DSN is not set: errors are only in the logs (design/MONITORING.md).');
  if (live && !String(env.SUPPORT_WHATSAPP_NUMBER || '').trim() && !String(env.SUPPORT_EMAIL || '').trim()) warnings.push('Neither SUPPORT_WHATSAPP_NUMBER nor SUPPORT_EMAIL is set: members have no support contact on expired cards.');
  return { problems, warnings };
}

module.exports = { productionConfig };

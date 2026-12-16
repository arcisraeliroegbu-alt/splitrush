// Business facts shown on public pages and in the footer, in ONE place (design/FOOTER.md Part 0).
// A value that isn't confirmed is null, and anything that depends on it is not rendered.
// Never put secrets here: this file is public. Env values are read per request, so a change to
// .env only needs a restart.

const SITE = {
  name: 'SplitRush',
  tagline: 'Share subscriptions. Split the cost.',
  subline: 'A subscription-sharing marketplace for Nigeria.',
  legalEntity: 'Redbox Communication',   // D1: the CAC-registered business that operates SplitRush (owner, 2026-12-13)
  location: 'Nigeria',               // D8
  paymentsLine: 'Payments are processed by Paystack and Flutterwave.',   // D7 (plain text, no logos)
  minimumAge: 18,                    // D11
  legalLastUpdated: '16 December 2026',  // date of the latest legal review (owner, 2026-12-13); change with every reviewed update
  // M1 (design/WITHDRAWALS.md v2.0): the payout time promised to members. Withdrawals are paid by hand
  // by the owner; only promise what is met every day, weekends included.
  payoutTimeText: 'within 24 hours',
};

// D2: the support mailbox. Hidden while SUPPORT_EMAIL is unset or not a plain email address.
function supportEmail() {
  const value = String(process.env.SUPPORT_EMAIL || '').trim();
  return /^[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}$/i.test(value) ? value : null;
}

// D9: official WhatsApp Business number (digits only, country code first).
function whatsappNumber() {
  const digits = String(process.env.SUPPORT_WHATSAPP_NUMBER || '').replace(/[\s()+-]/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

// Canonical URLs use APP_URL (or APP_BASE_URL); none are rendered if neither is a valid http(s) URL.
function appUrl() {
  const raw = String(process.env.APP_URL || process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) ? raw : null;
  } catch {
    return null;
  }
}

// The resolved values views receive as `site` (res.locals.site, set in src/app.js).
function siteLocals() {
  const whatsapp = whatsappNumber();
  return {
    ...SITE,
    supportEmail: supportEmail(),
    whatsappUrl: whatsapp ? `https://wa.me/${whatsapp}` : null,
    appUrl: appUrl(),
    isProduction: process.env.NODE_ENV === 'production',
    fundingProvider: process.env.PAYMENT_PROVIDER === 'paystack' ? 'paystack' : 'flutterwave',
  };
}

module.exports = { SITE, supportEmail, whatsappNumber, appUrl, siteLocals };

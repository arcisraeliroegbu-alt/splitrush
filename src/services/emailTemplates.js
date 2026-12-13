const { SITE, appUrl } = require('../config/site');

// Email colours from design/DESIGN.md (blue theme). Email clients ignore CSS variables, so the
// values are written out here; keep them in step with public/css/base.css.
const BRAND = {
  ink: '#111112',        // --black: headings and body text
  accent: '#0040DC',     // --brand-600: buttons
  muted: '#606770',      // --gray-500: small print
  background: '#F6F6F6', // --gray-50: the band around the card
  rule: '#E4E6EA',       // hairline under the logo and above the footer
};
const FONT = "Figtree,'Segoe UI',Helvetica,Arial,sans-serif";

// The site logo (views/partials/site-logo.ejs) as a PNG: Gmail and Outlook don't show SVG. 600x180
// with its own white margin, shown at 160x48. Bump LOGO_VERSION when the artwork changes, so
// clients that cached the old file fetch the new one.
const LOGO_PATH = '/images/brand/email-logo.png';
const LOGO_VERSION = '1';
const LOGO_WIDTH = 160;
const LOGO_HEIGHT = 48;

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]));
}

// Recipients' mail clients must be able to fetch the logo, so only a public https address is used:
// EMAIL_LOGO_URL if set (e.g. a CDN, or an ngrok address while testing), otherwise APP_URL + the
// logo path. Local addresses (http://localhost, 127.0.0.1, …) are never put in an email.
function isPublicHttps(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:'
      && host !== 'localhost' && !host.endsWith('.localhost') && !host.endsWith('.local')
      && !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0$|\[?::1\]?$)/.test(host);
  } catch {
    return false;
  }
}

function logoUrl() {
  const override = String(process.env.EMAIL_LOGO_URL || '').trim();
  if (override) return isPublicHttps(override) ? override : null;
  const base = appUrl();
  return base && isPublicHttps(base) ? `${base}${LOGO_PATH}?v=${LOGO_VERSION}` : null;
}

// The logo links to the site when there is a public address. Without one (local development) the
// header shows the site name in the same place, so the email still renders cleanly.
function header() {
  const src = logoUrl();
  const home = appUrl();
  const homeLink = home && isPublicHttps(home) ? home : null;
  const mark = src
    ? `<img src="${escapeHtml(src)}" width="${LOGO_WIDTH}" height="${LOGO_HEIGHT}" alt="${escapeHtml(SITE.name)}" style="display:block;width:${LOGO_WIDTH}px;max-width:100%;height:auto;border:0;outline:none;text-decoration:none;color:${BRAND.ink};font-family:${FONT};font-size:22px;font-weight:600">`
    : `<span style="font-family:${FONT};font-size:22px;font-weight:600;color:${BRAND.ink}">${escapeHtml(SITE.name)}</span>`;
  const linked = homeLink ? `<a href="${escapeHtml(homeLink)}" style="text-decoration:none">${mark}</a>` : mark;
  return `<tr><td style="padding:20px 28px;border-bottom:1px solid ${BRAND.rule}">${linked}</td></tr>`;
}

// One button style for every email (DESIGN.md: blue pill, white semibold text). Table-based so
// Outlook keeps the padding and colour.
function button(url, label) {
  const safeUrl = escapeHtml(url);
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:26px 0"><tr>
        <td align="center" bgcolor="${BRAND.accent}" style="border-radius:999px;background:${BRAND.accent}">
          <a href="${safeUrl}" style="display:inline-block;padding:13px 24px;border-radius:999px;background:${BRAND.accent};color:#ffffff;font-family:${FONT};font-size:16px;font-weight:600;line-height:22px;text-decoration:none">${escapeHtml(label)}</a>
        </td></tr></table>`;
}

function layout({ preheader, title, content }) {
  return `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="x-apple-disable-message-reformatting">
    <meta name="color-scheme" content="light">
    <meta name="supported-color-schemes" content="light">
    <title>${escapeHtml(title)}</title>
  </head>
  <body style="margin:0;padding:0;background:${BRAND.background};font-family:${FONT};color:${BRAND.ink};-webkit-text-size-adjust:100%">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${escapeHtml(preheader)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${BRAND.background}" style="background:${BRAND.background};padding:32px 12px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="width:100%;max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
          ${header()}
          <tr><td style="padding:30px 28px;font-family:${FONT};color:${BRAND.ink}">
            <h1 style="margin:0 0 16px;font-family:${FONT};font-size:24px;font-weight:600;line-height:1.3;color:${BRAND.ink}">${escapeHtml(title)}</h1>
            ${content}
          </td></tr>
          <tr><td style="padding:18px 28px;color:${BRAND.muted};font-family:${FONT};font-size:12px;line-height:1.5;border-top:1px solid ${BRAND.rule}">${escapeHtml(SITE.name)} · ${escapeHtml(SITE.tagline)}</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

function actionEmail({ title, preheader, greeting, message, buttonText, url, expiry, subject }) {
  const safeUrl = escapeHtml(url);
  const html = layout({
    title,
    preheader,
    content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(greeting)},</p>
      <p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
      ${button(url, buttonText)}
      <p style="font-size:13px;line-height:1.6;color:${BRAND.muted}">${escapeHtml(expiry)} If you did not request this, you can ignore this email.</p>
      <p style="font-size:12px;line-height:1.6;color:${BRAND.muted};word-break:break-all">If the button does not work, copy this link:<br>${safeUrl}</p>`,
  });
  const text = `${title}\n\nHi ${greeting},\n\n${message}\n\n${buttonText}: ${url}\n\n${expiry} If you did not request this, you can ignore this email.`;
  return { subject, html, text };
}

function verification({ name, url }) {
  return actionEmail({
    title: 'Verify your email address',
    preheader: 'Confirm your email to finish setting up SplitRush.',
    greeting: name || 'there',
    message: 'Please confirm this email address to finish setting up your SplitRush account.',
    buttonText: 'Verify email',
    url,
    expiry: 'This link expires in 24 hours.',
    subject: 'Verify your SplitRush email',
  });
}

function passwordReset({ name, url }) {
  return actionEmail({
    title: 'Reset your password',
    preheader: 'Use this secure link to choose a new SplitRush password.',
    greeting: name || 'there',
    message: 'We received a request to reset the password for your SplitRush account.',
    buttonText: 'Reset password',
    url,
    expiry: 'This link expires in 30 minutes.',
    subject: 'Reset your SplitRush password',
  });
}

function welcome({ name, url }) {
  const greeting = name || 'there';
  return {
    subject: 'Welcome to SplitRush',
    html: layout({
      title: 'Welcome to SplitRush',
      preheader: 'Your account is ready. Explore subscriptions on SplitRush.',
      content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(greeting)},</p>
        <p style="font-size:16px;line-height:1.6">Your email is verified and your SplitRush account is ready. Find a subscription to join or share one with others.</p>
        ${button(url, 'Explore SplitRush')}`,
    }),
    text: `Welcome to SplitRush\n\nHi ${greeting},\n\nYour email is verified and your SplitRush account is ready. Find a subscription to join or share one with others.\n\nExplore SplitRush: ${url}`,
  };
}

// Account activity (access delivery, problems, refunds, earnings, withdrawals). The message is the
// in-app notification text, which never contains login details or anything a user typed.
function notification({ name, message, url }) {
  const html = layout({
    title: 'Update from SplitRush',
    preheader: message,
    content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(name)},</p>
      <p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
      ${button(url, 'Open SplitRush')}
      <p style="font-size:12px;line-height:1.6;color:${BRAND.muted}">We will never email you passwords or login details. They are only shown inside SplitRush.</p>`,
  });
  const text = `Update from SplitRush

Hi ${name},

${message}

Open SplitRush: ${url}

We will never email you passwords or login details.`;
  return { subject: `SplitRush: ${message.length > 70 ? `${message.slice(0, 67)}...` : message}`, html, text };
}

// Settings: confirm a new email address. Sent to the NEW address only.
function emailChange({ name, url }) {
  return actionEmail({
    title: 'Confirm your new email address',
    preheader: 'Confirm this address to use it for your SplitRush account.',
    greeting: name || 'there',
    message: 'Confirm this email address to make it the email for your SplitRush account. Your current email stays active until you confirm.',
    buttonText: 'Confirm new email',
    url,
    expiry: 'This link expires in 24 hours.',
    subject: 'Confirm your new SplitRush email',
  });
}

// Security alert sent straight to a specific address (the OLD address during an email change, which
// the notification job can no longer reach after the swap). Our own fixed text only.
function securityAlert({ name, message, url }) {
  const html = layout({
    title: 'Security alert',
    preheader: message,
    content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(name || 'there')},</p>
      <p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
      <p style="font-size:16px;line-height:1.6">If this wasn't you, secure your account and contact support.</p>
      ${button(url, 'Contact support')}`,
  });
  const text = `Security alert\n\nHi ${name || 'there'},\n\n${message}\n\nIf this wasn't you, secure your account and contact support: ${url}`;
  return { subject: 'SplitRush security alert', html, text };
}

// "Confirm it's you" code (design/WITHDRAWALS.md §4C.3). The code is the only dynamic part.
function confirmationCode({ name, code }) {
  const message = `Your SplitRush confirmation code is ${code}. It expires in 10 minutes. Never share this code with anyone, including SplitRush staff.`;
  const html = layout({
    title: 'Your confirmation code',
    preheader: "Use this code to confirm it's you.",
    content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(name || 'there')},</p>
      <p style="font-size:30px;font-weight:600;letter-spacing:6px;margin:20px 0">${escapeHtml(code)}</p>
      <p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
      <p style="font-size:13px;line-height:1.6;color:${BRAND.muted}">If you didn't ask for this code, someone may be trying to use your account. Change your password or contact support.</p>`,
  });
  return { subject: 'Your SplitRush confirmation code', html, text: `Hi ${name || 'there'},

${message}

If you didn't ask for this code, contact support.` };
}

// Email verification code (owner decision, 2026-12-06): sent to a new password sign-up's address.
function emailVerificationCode({ name, code }) {
  const message = `Your SplitRush verification code is ${code}. Enter it on SplitRush to verify your email address. It expires in 10 minutes. Never share this code with anyone, including SplitRush staff.`;
  const html = layout({
    title: 'Verify your email address',
    preheader: 'Your 6-digit code to verify your email.',
    content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(name || 'there')},</p>
      <p style="font-size:30px;font-weight:600;letter-spacing:6px;margin:20px 0">${escapeHtml(code)}</p>
      <p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
      <p style="font-size:13px;line-height:1.6;color:${BRAND.muted}">If you didn't create a SplitRush account, you can ignore this email.</p>`,
  });
  return { subject: 'Your SplitRush verification code', html, text: `Hi ${name || 'there'},

${message}

If you didn't create a SplitRush account, you can ignore this email.` };
}

module.exports = { verification, passwordReset, welcome, notification, emailChange, securityAlert, confirmationCode, emailVerificationCode };

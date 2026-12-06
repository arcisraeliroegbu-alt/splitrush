const BRAND = {
  ink: '#14232d',
  accent: '#ff28ff',
  muted: '#667781',
  background: '#f4f6f8',
};

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]));
}

function layout({ preheader, title, content }) {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;background:${BRAND.background};font-family:Arial,Helvetica,sans-serif;color:${BRAND.ink}">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${BRAND.background};padding:32px 12px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border-radius:16px;overflow:hidden">
          <tr><td style="padding:22px 28px;background:${BRAND.ink};color:#fff;font-size:22px;font-weight:600">Split<span style="color:${BRAND.accent}">Rush</span></td></tr>
          <tr><td style="padding:30px 28px">
            <h1 style="margin:0 0 16px;font-size:24px;line-height:1.3">${escapeHtml(title)}</h1>
            ${content}
          </td></tr>
          <tr><td style="padding:18px 28px;color:${BRAND.muted};font-size:12px;border-top:1px solid #e8edf0">SplitRush · Subscription sharing, made simpler.</td></tr>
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
      <p style="margin:26px 0">
        <a href="${safeUrl}" style="display:inline-block;padding:13px 20px;border-radius:999px;background:${BRAND.accent};color:${BRAND.ink};font-weight:600;text-decoration:none">${escapeHtml(buttonText)}</a>
      </p>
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
        <p style="margin:26px 0"><a href="${escapeHtml(url)}" style="display:inline-block;padding:13px 20px;border-radius:999px;background:${BRAND.accent};color:${BRAND.ink};font-weight:600;text-decoration:none">Explore SplitRush</a></p>`,
    }),
    text: `Welcome to SplitRush\n\nHi ${greeting},\n\nYour email is verified and your SplitRush account is ready. Find a subscription to join or share one with others.\n\nExplore SplitRush: ${url}`,
  };
}

// Account activity (access delivery, problems, refunds, earnings, withdrawals). The message is the
// in-app notification text, which never contains login details or anything a user typed.
function notification({ name, message, url }) {
  const safeUrl = escapeHtml(url);
  const html = layout({
    title: 'Update from SplitRush',
    preheader: message,
    content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(name)},</p>
      <p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
      <p style="margin:26px 0">
        <a href="${safeUrl}" style="display:inline-block;padding:13px 20px;border-radius:999px;background:${BRAND.accent};color:${BRAND.ink};font-weight:600;text-decoration:none">Open SplitRush</a>
      </p>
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
  const safeUrl = escapeHtml(url);
  const html = layout({
    title: 'Security alert',
    preheader: message,
    content: `<p style="font-size:16px;line-height:1.6">Hi ${escapeHtml(name || 'there')},</p>
      <p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
      <p style="font-size:16px;line-height:1.6">If this wasn't you, secure your account and contact support.</p>
      <p style="margin:26px 0">
        <a href="${safeUrl}" style="display:inline-block;padding:13px 20px;border-radius:999px;background:${BRAND.accent};color:${BRAND.ink};font-weight:600;text-decoration:none">Contact support</a>
      </p>`,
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

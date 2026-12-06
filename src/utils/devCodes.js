// Local development only: when an emailed code (sign-up verification or "Confirm it's you") can't be sent,
// print it in the server terminal so any email address can be tested without a verified email domain.
// Needs DEV_SHOW_EMAIL_CODES=true AND NODE_ENV not "production"; server.js refuses to start with it on in
// production. Never used for anything but codes, and the code is still only valid for that account.
const enabled = () => process.env.DEV_SHOW_EMAIL_CODES === 'true' && process.env.NODE_ENV !== 'production';

function show(kind, email, code) {
  console.warn(`[dev] ${kind} code for ${email}: ${code}  (email not sent; DEV_SHOW_EMAIL_CODES is on)`);
}

module.exports = { enabled, show };

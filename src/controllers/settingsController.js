// Settings page and its JSON API (design/SETTINGS.md). Thin: the work is in settingsService and
// payoutAccountService. The user always comes from the session (req.user).
const { asyncHandler } = require('../utils/errors');
const settings = require('../services/settingsService');
const payoutAccounts = require('../services/payoutAccountService');
const reauth = require('../services/reauthService');
const { setSessionCookie } = require('./authController');
const footerLinks = require('../config/footerLinks');

// /home/settings is the menu; each row opens one section page.
const SECTIONS = {
  profile: 'Profile',
  contact: 'Contact details',
  payout: 'Payout account',
  'close-account': 'Close account',
  notifications: 'Notifications',
  security: 'Security',
  privacy: 'Privacy & support',
};

exports.page = asyncHandler(async (req, res, next) => {
  const section = req.params.section || null;
  if (section && !Object.prototype.hasOwnProperty.call(SECTIONS, section)) return next();   // unknown -> 404
  const data = await settings.overview(req.user.id);
  res.set('Cache-Control', 'private, no-store');
  return res.render('pages/settings', {
    title: section ? `SplitRush | ${SECTIONS[section]}` : 'SplitRush | Settings',
    section,
    sectionTitle: section ? SECTIONS[section] : null,
    user: req.user,
    pageCss: ['dashboard', 'share', 'access', 'settings', 'withdraw'],
    settings: data,
    pinLength: require('../config/constants').WITHDRAWAL_PIN_LENGTH,     // the Withdraw window (payout section)
    supportLinks: footerLinks.settingsLinks(),
    noindex: true,
  });
});

exports.overview = asyncHandler(async (req, res) => res.json(await settings.overview(req.user.id)));

exports.updateProfile = asyncHandler(async (req, res) => res.json(await settings.updateProfile(req.user.id, req.body)));

exports.startEmailChange = asyncHandler(async (req, res) => res.status(202).json(await settings.startEmailChange(req.user.id, req.body)));
exports.cancelEmailChange = asyncHandler(async (req, res) => res.json(await settings.cancelEmailChange(req.user.id)));

exports.verifyEmailChange = asyncHandler(async (req, res) => {
  const { state } = await settings.completeEmailChange(req.query.token);
  const messages = {
    changed: { heading: 'Email address changed', message: 'Your new email address is confirmed and is now the email for your SplitRush account. For your security you were signed out everywhere: sign in again with your new email address.' },
    expired: { heading: 'Link expired', message: 'This link has expired. Start the email change again from Settings.' },
    taken: { heading: 'Email already in use', message: 'Another account now uses this email address, so it could not be changed. Your email was not changed.' },
    invalid: { heading: 'Invalid link', message: 'This link is invalid or has already been used.' },
  };
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
  res.render('pages/email-verification', {
    title: `${messages[state].heading} | SplitRush`,
    state: state === 'changed' ? 'verified' : state,
    ...messages[state],
  });
});

exports.resolvePayoutAccount = asyncHandler(async (req, res) => res.json(await payoutAccounts.preview(req.user.id, req.body)));
exports.savePayoutAccount = asyncHandler(async (req, res) => {
  const result = await payoutAccounts.save(req.user.id, req.body, req.cookies[reauth.COOKIE]);
  // The grant stays valid for one pin_set inside its 10 minutes (§4C.4); otherwise it's spent.
  res.status(201).json(result);
});

// "Confirm it's you": which method this account uses (decided here, never by the browser).
exports.confirmMethod = asyncHandler(async (req, res) => res.json({ method: await reauth.methodFor(req.user.id) }));
exports.sendConfirmCode = asyncHandler(async (req, res) => res.json(await reauth.sendCode(req.user.id, req.body.purpose)));
exports.confirm = asyncHandler(async (req, res) => {
  const token = await reauth.confirm(req.user.id, req.body.purpose, req.body);
  reauth.setCookie(res, token);
  res.json({ confirmed: true, purpose: req.body.purpose });
});

exports.setLegalName = asyncHandler(async (req, res) => {
  const result = await settings.setLegalName(req.user.id, req.body.legalName, req.cookies[reauth.COOKIE]);
  if (!result.firstSet) reauth.clearCookie(res);     // the legal_name grant was used
  res.json(result);
});

// Withdrawal PIN (design/WITHDRAWALS.md Part 4A).
const pins = require('../services/pinService');
exports.setPin = asyncHandler(async (req, res) => {
  const result = await pins.setPin(req.user.id, req.body, req.cookies[reauth.COOKIE]);
  res.status(201).json(result);
});
exports.changePin = asyncHandler(async (req, res) => res.json(await pins.changePin(req.user.id, req.body)));
exports.resetPin = asyncHandler(async (req, res) => {
  const result = await pins.resetPin(req.user.id, req.body, req.cookies[reauth.COOKIE]);
  reauth.clearCookie(res);                         // the pin_reset grant was used
  res.json(result);
});

exports.setNotifications = asyncHandler(async (req, res) => res.json(await settings.setEmailReminders(req.user.id, req.body.emailReminders)));

exports.changePassword = asyncHandler(async (req, res) => {
  const updated = await settings.changePassword(req.user.id, req.body);
  setSessionCookie(res, updated);               // a new session for this device; every other one has ended
  res.json({ message: 'Your password has been changed.' });
});

exports.revokeOtherSessions = asyncHandler(async (req, res) => {
  const updated = await settings.revokeOtherSessions(req.user.id);
  setSessionCookie(res, updated);
  res.json({ message: "You've been signed out of all other devices." });
});

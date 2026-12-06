const { Resend } = require('resend');
const templates = require('./emailTemplates');

let resendClient;
let configuredApiKey;

function getEmailConfig() {
  const apiKey = process.env.RESEND_API_KEY && process.env.RESEND_API_KEY.trim();
  const from = process.env.EMAIL_FROM && process.env.EMAIL_FROM.trim();
  const testRecipient = process.env.RESEND_TEST_RECIPIENT
    && process.env.RESEND_TEST_RECIPIENT.trim().toLowerCase();
  if (!apiKey || !from) return null;

  const senderAddress = (from.match(/<([^<>]+)>/) || [null, from])[1].trim().toLowerCase();
  const usesTestingSender = senderAddress.endsWith('@resend.dev');
  if (usesTestingSender && !testRecipient) return null;
  return { apiKey, from, senderAddress, testRecipient, usesTestingSender };
}

function isConfigured() {
  return Boolean(getEmailConfig());
}

function getClient(apiKey) {
  if (!resendClient || configuredApiKey !== apiKey) {
    resendClient = new Resend(apiKey);
    configuredApiKey = apiKey;
  }
  return resendClient;
}

async function send(to, template) {
  const config = getEmailConfig();
  if (!config) throw new Error('Resend email delivery is not configured');
  if (typeof to !== 'string' || !to.trim()) throw new Error('A valid email recipient is required');
  const recipient = to.trim().toLowerCase();
  if (config.usesTestingSender && recipient !== config.testRecipient) {
    throw new Error('Resend testing sender is restricted to the configured test recipient');
  }

  const { data, error } = await getClient(config.apiKey).emails.send({
    from: config.from,
    to: recipient,
    subject: template.subject,
    html: template.html,
    text: template.text,
  });
  if (error) {
    const deliveryError = new Error(`Resend email delivery failed: ${error.message || 'provider error'}`);
    deliveryError.code = error.name || 'RESEND_ERROR';
    throw deliveryError;
  }
  return data;
}

async function sendVerification(to, url, name) {
  return send(to, templates.verification({ name, url }));
}

async function sendPasswordReset(to, url, name) {
  return send(to, templates.passwordReset({ name, url }));
}

async function sendWelcome(to, name, url) {
  return send(to, templates.welcome({ name, url }));
}

async function sendNotification(to, name, message, url) {
  return send(to, templates.notification({ name, message, url }));
}

async function sendEmailChange(to, url, name) {
  return send(to, templates.emailChange({ name, url }));
}

async function sendSecurityAlert(to, name, message, url) {
  return send(to, templates.securityAlert({ name, message, url }));
}

async function sendConfirmationCode(to, name, code) {
  return send(to, templates.confirmationCode({ name, code }));
}

async function sendEmailVerificationCode(to, name, code) {
  return send(to, templates.emailVerificationCode({ name, code }));
}

module.exports = {
  isConfigured, sendPasswordReset, sendVerification, sendWelcome, sendNotification, sendEmailChange, sendSecurityAlert, sendConfirmationCode, sendEmailVerificationCode,
};

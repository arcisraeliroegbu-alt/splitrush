const test = require('node:test');
const assert = require('node:assert/strict');
const emailService = require('../src/services/emailService');
const templates = require('../src/services/emailTemplates');

async function withEnvironment(values, callback) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('Resend testing sender requires an explicit allowlisted recipient', async () => {
  await withEnvironment({
    RESEND_API_KEY: 'test-key',
    EMAIL_FROM: 'SplitRush <onboarding@resend.dev>',
    RESEND_TEST_RECIPIENT: undefined,
  }, async () => {
    assert.equal(emailService.isConfigured(), false);
  });
});

test('Resend testing sender rejects recipients outside its allowlist without sending', async () => {
  const originalFetch = global.fetch;
  let fetchAttempted = false;
  global.fetch = async () => {
    fetchAttempted = true;
    throw new Error('Network access is disabled in this test');
  };
  try {
    await withEnvironment({
      RESEND_API_KEY: 'test-key',
      EMAIL_FROM: 'SplitRush <onboarding@resend.dev>',
      RESEND_TEST_RECIPIENT: 'registered@example.com',
    }, async () => {
      await assert.rejects(
        emailService.sendVerification('someone@example.com', 'https://localhost/verify-email', 'Member'),
        /restricted to the configured test recipient/,
      );
    });
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(fetchAttempted, false);
});

test('transactional templates escape dynamic names and links', () => {
  const message = templates.verification({
    name: '<img src=x onerror=alert(1)>',
    url: 'https://localhost/verify?token=<script>',
  });
  assert.doesNotMatch(message.html, /<img src=x/);
  assert.match(message.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(message.html, /&lt;script&gt;/);
});

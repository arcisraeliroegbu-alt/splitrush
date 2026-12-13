// Every transactional email uses the shared branded layout: the logo PNG from a public https address
// (never localhost), the blue button, and the same footer. Dynamic values, links and codes survive.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const templates = require('../src/services/emailTemplates');

const URL_ = 'https://example.test/action?token=abc&x=1';
const ALL = {
  verification: () => templates.verification({ name: 'Ada', url: URL_ }),
  passwordReset: () => templates.passwordReset({ name: 'Ada', url: URL_ }),
  welcome: () => templates.welcome({ name: 'Ada', url: URL_ }),
  notification: () => templates.notification({ name: 'Ada', message: 'Your seat is ready.', url: URL_ }),
  emailChange: () => templates.emailChange({ name: 'Ada', url: URL_ }),
  securityAlert: () => templates.securityAlert({ name: 'Ada', message: 'Your password was changed.', url: URL_ }),
  confirmationCode: () => templates.confirmationCode({ name: 'Ada', code: '482913' }),
  emailVerificationCode: () => templates.emailVerificationCode({ name: 'Ada', code: '482913' }),
};

function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key]; else process.env[key] = values[key];
  }
  try { return fn(); } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
}

test('the module exports exactly the templates checked here', () => {
  assert.deepEqual(Object.keys(templates).sort(), Object.keys(ALL).sort());
});

test('every email shows the logo from APP_URL when it is public https', () => {
  withEnv({ APP_URL: 'https://splitrush.example', EMAIL_LOGO_URL: undefined }, () => {
    for (const [name, render] of Object.entries(ALL)) {
      const { subject, html, text } = render();
      assert.ok(subject && text, `${name}: subject and text`);
      const img = html.match(/<img [^>]*>/g) || [];
      assert.equal(img.length, 1, `${name}: one image`);
      assert.match(img[0], /src="https:\/\/splitrush\.example\/images\/brand\/email-logo\.png\?v=\d+"/, name);
      assert.match(img[0], /alt="SplitRush"/, name);
      assert.match(img[0], /width="160" height="48"/, name);
      assert.match(html, /<a href="https:\/\/splitrush\.example" [^>]*><img /, `${name}: logo links home`);
      assert.doesNotMatch(html, /#ff28ff|localhost/i, `${name}: no old accent or local address`);
      assert.match(html, /SplitRush · Share subscriptions/, `${name}: footer`);
    }
  });
});

test('buttons are the blue pill and keep their links; codes and messages are intact', () => {
  withEnv({ APP_URL: 'https://splitrush.example', EMAIL_LOGO_URL: undefined }, () => {
    for (const name of ['verification', 'passwordReset', 'welcome', 'notification', 'emailChange', 'securityAlert']) {
      const { html, text } = ALL[name]();
      assert.match(html, /bgcolor="#0040DC"/, name);
      assert.match(html, /<a href="https:\/\/example\.test\/action\?token=abc&amp;x=1" style="display:inline-block[^"]*color:#ffffff/, name);
      assert.match(text, /https:\/\/example\.test\/action\?token=abc&x=1/, `${name}: text link`);
    }
    assert.match(ALL.confirmationCode().html, />482913</);
    assert.match(ALL.emailVerificationCode().text, /482913/);
    assert.match(ALL.notification().html, /Your seat is ready\./);
    assert.match(ALL.notification().subject, /^SplitRush: Your seat is ready\./);
  });
});

test('a local or plain-http address never goes into an email; the site name shows instead', () => {
  for (const appUrl of ['http://localhost:3000', 'https://localhost:3000', 'https://127.0.0.1', 'https://192.168.1.4', 'http://splitrush.example']) {
    withEnv({ APP_URL: appUrl, EMAIL_LOGO_URL: undefined }, () => {
      const { html } = ALL.welcome();
      assert.doesNotMatch(html, /<img /, appUrl);
      assert.match(html, /<span [^>]*>SplitRush<\/span>/, appUrl);
    });
  }
});

test('EMAIL_LOGO_URL overrides the logo address only when it is public https', () => {
  withEnv({ APP_URL: 'http://localhost:3000', EMAIL_LOGO_URL: 'https://cdn.example/logo.png' }, () => {
    assert.match(ALL.welcome().html, /<img src="https:\/\/cdn\.example\/logo\.png"/);
  });
  withEnv({ APP_URL: 'https://splitrush.example', EMAIL_LOGO_URL: 'http://localhost/logo.png' }, () => {
    assert.doesNotMatch(ALL.welcome().html, /<img /);
  });
});

test('the logo PNG exists and is served to other origins', async () => {
  const file = path.join(__dirname, '..', 'public', 'images', 'brand', 'email-logo.png');
  const head = fs.readFileSync(file).subarray(0, 24);
  assert.equal(head.subarray(1, 4).toString(), 'PNG');
  assert.equal(head.readUInt32BE(16), 600);
  assert.equal(head.readUInt32BE(20), 180);   // 10:3, shown at 160x48

  const app = require('../src/app');
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/images/brand/email-logo.png`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /image\/png/);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    await res.arrayBuffer();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

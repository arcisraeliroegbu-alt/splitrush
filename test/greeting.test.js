'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { homeGreeting, SLOTS } = require('../src/utils/greeting');

const user = { id: '7b0f6a5e-1c2d-4e3f-8a9b-0c1d2e3f4a5b', first_name: 'Ada', full_name: 'Ada Obi' };
// Lagos is UTC+1 all year: 07:00 UTC = 08:00 Lagos.
const at = (isoUtc) => new Date(isoUtc);

test('greeting follows the time of day in Lagos', () => {
  assert.equal(homeGreeting(user, at('2026-12-13T07:00:00Z')).slot, 'morning');    // 08:00
  assert.equal(homeGreeting(user, at('2026-12-13T11:00:00Z')).slot, 'afternoon');  // 12:00
  assert.equal(homeGreeting(user, at('2026-12-13T15:00:00Z')).slot, 'evening');    // 16:00
  assert.equal(homeGreeting(user, at('2026-12-13T20:00:00Z')).slot, 'night');      // 21:00
  assert.equal(homeGreeting(user, at('2026-12-13T02:00:00Z')).slot, 'night');      // 03:00
  assert.equal(homeGreeting(user, at('2026-12-13T04:00:00Z')).slot, 'morning');    // 05:00
});

test('the same member sees the same line all day, and it uses their first name', () => {
  const a = homeGreeting(user, at('2026-12-13T07:05:00Z')).text;
  const b = homeGreeting(user, at('2026-12-13T10:55:00Z')).text;
  assert.equal(a, b);
  assert.match(a, /Ada/);
  const morning = SLOTS.find((s) => s.key === 'morning').lines.map((line) => line('Ada'));
  assert.ok(morning.includes(a));
});

test('falls back to full_name, then to a plain line without a name', () => {
  assert.match(homeGreeting({ id: user.id, full_name: 'Chidi Okeke' }, at('2026-12-13T07:00:00Z')).text, /Chidi/);
  assert.equal(homeGreeting({ id: user.id }, at('2026-12-13T07:00:00Z')).text, 'Good morning ☀️');
  assert.equal(homeGreeting({ id: user.id, first_name: '  ' }, at('2026-12-13T20:00:00Z')).text, 'Still awake? 🌙');
});

test('no greeting contains a number', () => {
  SLOTS.forEach((slot) => slot.lines.forEach((line) => assert.doesNotMatch(line('Ada'), /\d/)));
});

test('the dashboard shows the greeting as its heading, escaped', async () => {
  const ejs = require('ejs');
  const path = require('node:path');
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'pages', 'dashboard.ejs'), {
    title: 'x', user: { id: user.id, full_name: '<b>x</b>', email: 'a@example.com' }, pageCss: ['dashboard'],
    greeting: { slot: 'morning', text: 'Good morning, <b>x</b> ☀️' }, avatarUri: () => 'data:,', site: {},
  }, { async: false }).catch((error) => { throw error; });
  assert.match(html, /<h1 class="dashboard-greeting"[^>]*>Good morning, &lt;b&gt;x&lt;\/b&gt; ☀️<\/h1>/);
});

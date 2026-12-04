// Landing-card calculations (DESIGN.md §5.6) and that the landing template renders real data.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');
const { toOffer } = require('../src/controllers/public.controller');

const row = (overrides = {}) => ({
  id: '11111111-1111-4111-8111-111111111111', title: 'Netflix Premium 4K', service_name: 'Netflix',
  plan_name: 'Premium 4K', category_name: 'Streaming', category_slug: 'streaming', logo_path: null,
  plan_price: 220000, original_price: 850000, total_seats: 4, available_seats: 2,
  ownership_type: 'member', verification_status: 'verified', billing_period: 'monthly', ...overrides,
});

test('seats, fill and discount come from the listing row', () => {
  const offer = toOffer(row());
  assert.equal(offer.seatsLeft, 2);
  assert.equal(offer.seatsTaken, 2);
  assert.equal(offer.filledPct, 50);
  assert.equal(offer.discountPct, 74);             // 1 - 2200/8500
  assert.equal(offer.periodSuffix, '/mo');
  assert.equal(offer.hostBadge, 'Verified');
  assert.equal(offer.hostBadgeIcon, '/images/badges/verified.svg');
});

test('no crossed-out price or "% off" when the original price is missing or not higher', () => {
  for (const original of [null, 0, 220000, 100000]) {
    const offer = toOffer(row({ original_price: original }));
    assert.equal(offer.discountPct, 0);
    assert.equal(offer.original, 0);
  }
});

test('host badge: official listings are managed, unverified hosts get no badge', () => {
  assert.equal(toOffer(row({ ownership_type: 'official' })).hostBadge, 'Splitrush');
  assert.equal(toOffer(row({ ownership_type: 'official' })).hostBadgeIcon, '/images/badges/splitrush.svg');
  assert.equal(toOffer(row({ verification_status: 'pending' })).hostBadge, null);
});

test('available seats are clamped to the listing size', () => {
  assert.equal(toOffer(row({ available_seats: 9 })).seatsLeft, 4);
  assert.equal(toOffer(row({ available_seats: -1 })).seatsLeft, 0);
});

test('landing template renders listings, categories and the join hook; escapes text', async () => {
  const offers = [toOffer(row()), toOffer(row({ id: '22222222-2222-4222-8222-222222222222', service_name: '<b>Evil</b>', original_price: null, available_seats: 1 }))];
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'pages', 'landing.ejs'), {
    title: 'SplitRush', offers, search: '', maxDiscount: 74, user: null,
    categories: [{ id: 'c1', name: 'Streaming', slug: 'streaming', icon_path: null }], category: 'all',
    bodyClass: 'page-home', pageCss: ['home'],
    // What the controller and app middleware add (rule numbers in the copy; footer facts and links).
    rules: { fixHours: 24, releaseHours: 48, serviceFee: '10%' },
    site: require('../src/config/site').siteLocals(), footerLinks: require('../src/config/footerLinks'),
  }, { root: path.join(__dirname, '..', 'views') });
  assert.match(html, /<b>2 plans<\/b> · 3 open seats/);
  assert.match(html, /data-join-id="11111111-1111-4111-8111-111111111111"/);
  assert.match(html, /₦2,200<\/strong><span class="price__per">\/mo<\/span>/);
  assert.match(html, /74% off/);
  assert.match(html, /Last seat/);
  assert.match(html, /&lt;b&gt;Evil&lt;\/b&gt;/);                       // database text is escaped
  assert.doesNotMatch(html, /<b>Evil<\/b>/);
  assert.match(html, /data-cat="streaming"/);
  assert.match(html, /data-auth="signup"/);                             // signed out: sign-up goes to the auth dialog
  assert.match(html, /save up to 74%/);
});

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
  ownership_type: 'member', verification_status: 'verified', billing_period: 'monthly', host_username: 'ada',
  description: 'Family plan <i>shared</i> fairly', ...overrides,
});

test('seats, fill and discount come from the listing row', () => {
  const offer = toOffer(row());
  assert.equal(offer.seatsLeft, 2);
  assert.equal(offer.seatsTaken, 2);
  assert.equal(offer.filledPct, 50);
  assert.equal(offer.discountPct, 74);             // 1 - 2200/8500
  assert.equal(offer.periodSuffix, '/mo');
  assert.equal(offer.hostBadge, 'Verified');
  assert.equal(offer.cardTitle, 'Netflix Premium 4K');                 // service + plan
  assert.equal(offer.hostBadgeIcon, '/images/badges/verified.svg');
  assert.equal(offer.hostBadgeKind, 'verified');
});

test('no crossed-out price or "% off" when the original price is missing or not higher', () => {
  for (const original of [null, 0, 220000, 100000]) {
    const offer = toOffer(row({ original_price: original }));
    assert.equal(offer.discountPct, 0);
    assert.equal(offer.original, 0);
  }
});

test('host badge: official listings are managed, unverified hosts get no badge', () => {
  assert.equal(toOffer(row({ ownership_type: 'official' })).hostBadge, 'SplitRush');
  assert.equal(toOffer(row({ ownership_type: 'official' })).hostBadgeIcon, '/images/badges/splitrush.svg');
  assert.equal(toOffer(row({ verification_status: 'pending' })).hostBadge, null);
  assert.equal(toOffer(row()).hostHandle, 'ada');
  assert.equal(toOffer(row({ ownership_type: 'official' })).hostHandle, 'SplitRush');
  assert.equal(toOffer(row({ host_username: null })).hostHandle, null);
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
    site: require('../src/config/site').siteLocals(), footerLinks: require('../src/config/footerLinks'), avatarUri: require('../src/utils/avatar').avatarUri,
  }, { root: path.join(__dirname, '..', 'views') });
  assert.doesNotMatch(html, /open seats<\/p>|id="search-toggle"|hero-search/);   // no count; no hero search box
  assert.doesNotMatch(html, /id="sort"|offers__head|offers__title|Explore subscriptions/);   // no heading or Sort above the cards
  // The hero, centred, in this order: headline, text, ONE search (with a Search button inside it; Enter
  // also submits), the category pills. No image, no other hero button; the nav has no search on this page.
  const hero = html.slice(html.indexOf('<section class="hero'), html.indexOf('<section class="offers'));
  assert.match(hero, /<h1>[\s\S]*<p class="lead">[\s\S]*<form class="site-search site-search--hero"[\s\S]*<\/form>[\s\S]*<div class="cats" id="cats">[\s\S]*data-cat="all"/);
  assert.equal((html.match(/id="site-search"/g) || []).length, 1, 'one search on the page');
  assert.doesNotMatch(hero, /<img|hero__visual|hero__cta|Explore subs/);
  assert.match(hero, /<form class="site-search site-search--hero"(?:(?!<\/form>)[\s\S])*<button class="btn btn--primary site-search__button" type="submit">Search<\/button>\s*<\/form>/);
  assert.equal((hero.match(/<button[^>]*type="submit"/g) || []).length, 1, 'the Search button is the only submit button in the hero');
  assert.doesNotMatch(html.slice(0, html.indexOf('<main')), /site-search/, 'no search in the landing nav');
  assert.match(html, /<h1><span class="hero__first">Share the price of<\/span> <span class="hero__line"><span class="rotator" id="rotator">/);   // "Share the price of" on one line, the word below
  assert.match(html, /<p class="lead">Save on the subscriptions you already use<\/p>/);
  assert.match(html, /data-join-id="11111111-1111-4111-8111-111111111111"/);
  assert.match(html, /<div class="grid" id="grid" data-card-opens-join>/, 'a click on a card opens its details');
  assert.match(html, /<span class="price__cur">₦<\/span><strong>2,200<\/strong><span class="price__per">\/mo<\/span>/);
  assert.match(html, /<s>₦8,500<\/s>/);
  assert.match(html, /<p class="card__sub">Premium 4K · by ada<\/p>/);   // plan + member seller
  assert.match(html, /2 of 4 seats left/);
  assert.match(html, /1 of 4 seats left/);
  assert.match(html, /<span class="card__off">74% off<\/span>/);
  assert.match(html, /Verified\s*<\/span>/);                             // host badge
  assert.doesNotMatch(html, /fairly|card__desc|Show more<\/button>/);    // no listing description on cards
  assert.match(html, /&lt;b&gt;Evil&lt;\/b&gt;/);                       // database text is escaped
  assert.doesNotMatch(html, /<b>Evil<\/b>/);
  assert.match(html, /data-cat="streaming"/);
  assert.match(html, /data-auth="signup"/);                             // signed out: the nav's Sign up opens the auth dialog
  assert.doesNotMatch(html, /save up to \d+%/, 'the subheading is only "Save on the subscriptions you already use" (owner, 2026-12-13)');
});

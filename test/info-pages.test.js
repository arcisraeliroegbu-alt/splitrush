// Footer, information/legal pages, contact form, Report a Problem and the admin Messages inbox
// (design/FOOTER.md Part 9). Runs the real Express app against a THROWAWAY PostgreSQL database built
// from db/schema.sql (dropped afterwards). Skipped automatically when no PostgreSQL server is reachable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
// Tests never use the developer's real Paystack settings from .env (no real Paystack calls).
process.env.PAYMENT_PROVIDER = 'flutterwave';
delete process.env.PAYSTACK_SECRET_KEY;
delete process.env.PAYSTACK_DVA_PREFERRED_BANK;
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const TEST_DB = `splitrush_info_${crypto.randomBytes(4).toString('hex')}`;
let available = Boolean(ADMIN_URL);
let db; let pool; let server; let base; let jwt; let wallet; let contact; let footerLinks;

const PUBLIC_PAGES = ['/how-it-works', '/about', '/faqs', '/contact', '/help', '/terms', '/privacy', '/refund-policy'];
const ip = () => `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`;

async function request(method, url, { user, body, csrf = true, forwardedFor = ip() } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const cookies = [];
  if (csrf) cookies.push(`csrf_token=${token}`);
  if (user) cookies.push(`token=${jwt.sign({ sub: user.id, sid: user.id, tokenVersion: user.token_version }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
  const response = await fetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      Accept: body ? 'application/json' : 'text/html',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(csrf ? { 'X-CSRF-Token': token } : {}),
      ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
      'X-Forwarded-For': forwardedFor,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, text, json, location: response.headers.get('location') };
}
const page = (url, user) => request('GET', url, { user });

const uid = () => crypto.randomBytes(3).toString('hex');
async function makeUser(label, role = 'user') {
  const { rows: [u] } = await db.query(
    `INSERT INTO users(email,full_name,first_name,last_name,role,email_verified) VALUES ($1,$2,$3,'Tester',$4,true) RETURNING id, email, token_version`,
    [`${label}-${uid()}@example.com`, `${label} Tester`, label, role]);
  await db.query('INSERT INTO wallets(user_id, available_balance) VALUES ($1, 2000000)', [u.id]);
  await db.query(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,'established','verified')`, [u.id]);
  return u;
}
async function joinedSeat(joiner, sharer, serviceName) {
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed) VALUES ($1,$2,'active','approved',true) RETURNING id`,
    [serviceName, `svc-${uid()}`]);
  const { rows: [listing] } = await db.query(
    `INSERT INTO subscriptions(owner_id,service_id,title,plan_price,total_seats,status,approval_status,sharing_method,approval_mode)
     VALUES ($1,$2,'Family plan',300000,4,'active','approved','invitation','automatic') RETURNING id`, [sharer.id, service.id]);
  const paid = await wallet.payWithWallet(joiner.id, listing.id, undefined, true, 'me@example.com');
  return paid.membershipId;
}
const humanToken = () => contact.formToken(Date.now() - 10000);
const validMessage = (extra = {}) => ({
  fullName: 'Ada Tester', email: 'ada@example.com', category: 'payment', subject: 'Transfer not showing',
  message: 'I sent money an hour ago and it has not shown in my wallet yet.', formToken: humanToken(), website: '', ...extra,
});

test.before(async () => {
  if (!available) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } catch (error) {
    available = false;
    console.warn(`[info-pages] skipped: ${error.message}`);
    return;
  } finally { await admin.end().catch(() => {}); }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  process.env.DATABASE_URL = url.toString();
  const schema = new Client({ connectionString: process.env.DATABASE_URL });
  await schema.connect();
  await schema.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await require('./support/adminSessions').trustTestAdmins(schema);
  await schema.end();
  Object.assign(process.env, {
    JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash', APP_URL: 'https://splitrush.example',
    WALLET_CHECKOUT_ENABLED: 'true', RUN_JOBS: 'false', NODE_ENV: 'test', SUPPORT_WHATSAPP_NUMBER: '2348011112222',
  });
  delete process.env.SUPPORT_EMAIL;
  jwt = require('jsonwebtoken');
  db = require('../src/config/database');
  pool = db.pool;
  wallet = require('../src/services/walletService');
  contact = require('../src/services/contactService');
  footerLinks = require('../src/config/footerLinks');
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  if (!ADMIN_URL) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } catch { /* nothing to clean up */ } finally { await admin.end().catch(() => {}); }
});

const it = (name, fn) => test(name, async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  await fn();
});

// ---- Footer ---------------------------------------------------------------------------------------
it('every footer link works: public pages for everyone, account pages for members, Report a Problem asks guests to sign in', async () => {
  const member = await makeUser('member');
  for (const href of footerLinks.allLinks()) {
    const pathOnly = href.split('#')[0];
    const res = await page(pathOnly, member);
    assert.equal(res.status, 200, `${href} as a member`);
  }
  for (const href of PUBLIC_PAGES) assert.equal((await page(href)).status, 200, `${href} as a guest`);
  const guest = await page('/home/report-problem');
  assert.equal(guest.status, 302);
  assert.equal(guest.location, `/?auth=login&next=${encodeURIComponent('/home/report-problem')}`);
});

it('the full footer shows only confirmed facts, and Account links depend on who is signed in', async () => {
  const guest = (await page('/about')).text;
  assert.match(guest, /<footer class="footer" role="contentinfo">/);
  assert.match(guest, /Payments are processed by Paystack and Flutterwave\./);
  assert.match(guest, /<p>Nigeria<\/p>/);
  assert.match(guest, new RegExp(`© ${new Date().getFullYear()} SplitRush\\. All rights reserved\\.`));
  assert.match(guest, /SplitRush is operated by Redbox Communication/);   // D1: the registered business
  assert.match(guest, /href="\/\?auth=login">Sign In</);
  assert.doesNotMatch(guest, />Dashboard</);
  const member = await makeUser('footer');
  const signedIn = (await page('/about', member)).text;
  assert.match(signedIn, /href="\/home">Dashboard</);
  assert.match(signedIn, /href="\/home\/transactions">Wallet</);
  assert.doesNotMatch(signedIn, />Sign In</);
});

it('signed-in pages have no footer (owner decision)', async () => {
  const member = await makeUser('nofooter');
  for (const url of ['/home', '/home/explore', '/home/subs', '/home/transactions', '/home/earnings', '/home/listings', '/home/share', '/home/report-problem']) {
    const res = await page(url, member);
    assert.equal(res.status, 200, url);
    // A page footer (the join modal's own action bar, <footer class="join-sheet__footer">, doesn't count).
    assert.doesNotMatch(res.text, /role="contentinfo"|class="(footer|dashboard-footer)"/, `${url} still has a footer`);
  }
});

it('no page shows a placeholder, an invented support address or an unconfirmed fact', async () => {
  const member = await makeUser('scan');
  for (const url of [...PUBLIC_PAGES, '/', '/home', '/home/subs', '/home/report-problem', '/help/getting-started', '/help/subscriptions', '/help/payments-wallet', '/help/refunds-disputes', '/help/account-security']) {
    const html = (await page(url, url.startsWith('/home') ? member : undefined)).text;
    assert.doesNotMatch(html, /\{\{|\}\}/, `${url} has a {{placeholder}}`);
    assert.doesNotMatch(html, /support@splitrush\.com/, `${url} shows the unconfirmed support email`);
    assert.doesNotMatch(html, />\s*(undefined|null|NaN)\s*</, `${url} renders undefined/null`);
    assert.doesNotMatch(html, /(100% Secure|Guaranteed Refunds|Escrow|Licensed by CBN|Bank-level security)/i, `${url} makes a forbidden claim`);
  }
  // No template in the repo hard-codes the address either.
  const views = path.join(__dirname, '..', 'views');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  for (const file of walk(views)) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /support@splitrush\.com/, file);
});

it('pages quote the live rules and the confirmed decisions', async () => {
  const faqs = (await page('/faqs')).text;
  assert.match(faqs, /10% service fee on top of the seat price/);              // D10
  assert.match(faqs, /between 15% and 25%/);                                   // pricing limits from settings
  assert.match(faqs, /up to <strong>48 hours after it ends<\/strong>/);       // D4
  assert.match(faqs, /added to your SplitRush wallet \(Spending balance\)/);   // D5
  assert.match(faqs, /You can withdraw your Spending balance/);               // D3
  assert.match(faqs, /12 hours or less aren/);                                 // D6, plain language
  assert.match(faqs, /₦5,000/);                                                // min_payout setting
  assert.doesNotMatch(faqs, /contact the Sharer/i);                            // no member–host messaging
  const terms = (await page('/terms')).text;
  assert.match(terms, /at least 18 years old/);                               // D11
  assert.doesNotMatch(terms, /Draft — pending legal review|Pending legal review/);  // reviewed: same text everywhere
  assert.match(terms, /SplitRush is operated by Redbox Communication/);
  assert.match(terms, /Last updated: 16 December 2026/);
  const contactPage = (await page('/contact')).text;
  assert.match(contactPage, /href="https:\/\/wa\.me\/2348011112222"/);        // D9
  assert.doesNotMatch(contactPage, /mailto:/);                                 // D2: no email set
});

it('production shows the reviewed text with its date and operator; canonical URLs use APP_URL', async () => {
  process.env.NODE_ENV = 'production';
  try {
    const terms = (await page('/terms')).text;
    assert.doesNotMatch(terms, /Draft — pending legal review/);
    assert.doesNotMatch(terms, /id="liability"/);
    assert.doesNotMatch(terms, /Pending legal review/);
    assert.match(terms, /<link rel="canonical" href="https:\/\/splitrush\.example\/terms">/);
    assert.match(terms, /Last updated: 16 December 2026/);
    assert.match(terms, /SplitRush is operated by Redbox Communication/);
    for (const url of ['/privacy', '/refund-policy']) {
      const text = (await page(url)).text;
      assert.match(text, /Last updated: 16 December 2026/, url);
      assert.doesNotMatch(text, /Pending legal review|Draft — pending/, url);
    }
    assert.match((await page('/privacy')).text, /Redbox Communication \("SplitRush"\) respects your privacy/);
  } finally {
    process.env.NODE_ENV = 'test';
  }
});

it('every in-page link on the Help Centre and FAQs points at a section that exists', async () => {
  const pages = {};
  for (const url of PUBLIC_PAGES) pages[url] = (await page(url)).text;
  for (const url of PUBLIC_PAGES) {
    for (const [, target, id] of pages[url].matchAll(/href="(\/[a-z-]+)?#([a-z0-9-]+)"/g)) {
      const html = target ? pages[target] : pages[url];
      if (!html) continue;                                                     // e.g. /#offers on the landing
      assert.ok(html.includes(`id="${id}"`), `${url} links ${target || ''}#${id}, which doesn't exist`);
    }
  }
});

// ---- Help Centre (five category cards -> /help/<category>, shared content with /faqs) -------------
const HELP = [
  ['getting-started', 'Getting started', 'New to SplitRush? Start here.', 13],
  ['subscriptions', 'Subscriptions', 'Access, problems and the end of your subscription.', 13],
  ['payments-wallet', 'Payments &amp; wallet', 'Funding, balances, earnings and withdrawals.', 20],
  ['refunds-disputes', 'Refunds &amp; disputes', 'When something goes wrong.', 13],
  ['account-security', 'Account &amp; security', 'Keep your account safe.', 12],
];
const detailsIn = (html) => [...html.matchAll(/<details id="([a-z0-9-]+)"><summary>([\s\S]*?) <span class="faq__icon"[\s\S]*?<\/summary><div>([\s\S]*?)<\/div><\/details>/g)]
  .map(([, id, q, a]) => ({ id, q, a }));

it('the Help Centre shows the five category cards in order, each linking to its own page', async () => {
  const html = (await page('/help')).text;
  const cards = [...html.matchAll(/<a class="help-card" href="([^"]+)">[\s\S]*?<span class="help-card__title">([^<]+)<\/span>\s*<span class="help-card__sub">([^<]+)<\/span>/g)]
    .map(([, href, title, sub]) => [href, title, sub]);
  assert.deepEqual(cards, HELP.map(([slug, title, sub]) => [`/help/${slug}`, title, sub]));
  assert.equal((html.match(/<svg class="help-icon"/g) || []).length, 5, 'one icon per card');
  assert.match(html, /href="\/faqs">all questions<\/a>/);
});

it('each category page lists its questions as accordions with real answers, and links back and onwards', async () => {
  for (const [slug, title, sub, count] of HELP) {
    const res = await page(`/help/${slug}`);
    assert.equal(res.status, 200, slug);
    const html = res.text;
    assert.match(html, new RegExp(`<h1>${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</h1>`));
    assert.ok(html.includes(sub));
    assert.match(html, /<title>[^<]+\| SplitRush Help Centre<\/title>/);
    assert.match(html, /<meta name="description" content="[^"]{40,}">/);
    const items = detailsIn(html);
    assert.equal(items.length, count, `${slug}: question count`);
    assert.equal(new Set(items.map((i) => i.id)).size, count, `${slug}: unique ids`);
    for (const item of items) {
      const text = item.a.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      assert.ok(text.length >= 60, `${slug}#${item.id}: answer too short`);
      assert.doesNotMatch(item.a, /undefined|NaN|\$\{|\{\{|TODO|lorem/i, `${slug}#${item.id}: placeholder or missing fact`);
    }
    for (const href of ['/help', '/faqs', '/contact', '/refund-policy', '/terms', '/privacy']) assert.ok(html.includes(`href="${href}"`), `${slug} links ${href}`);
    assert.doesNotMatch(html, /contact the Sharer/i);
  }
  assert.equal((await page('/help/not-a-topic')).status, 404);
});

it('the FAQ page shows every Help Centre question once, and old /faqs#links still resolve', async () => {
  const faqs = detailsIn((await page('/faqs')).text);
  const ids = faqs.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, 'no question repeated');
  const all = new Set();
  for (const [slug] of HELP) detailsIn((await page(`/help/${slug}`)).text).forEach((i) => all.add(i.id));
  assert.deepEqual([...all].sort(), [...ids].sort(), 'same questions as the Help Centre');
  for (const old of ['join-offer', 'access-instructions', 'expiry', 'access-problem', 'cancelling', 'fund-wallet', 'funding-not-showing',
    'pending-vs-available', 'withdrawals', 'dispute-window', 'partial-refunds', 'change-password', 'contact-details', 'close-account', 'stay-safe', 'become-sharer']) {
    assert.ok(ids.includes(old), `/faqs#${old} still exists`);
  }
});

it('every link inside the Help Centre answers works, and anchors exist', async () => {
  const member = await makeUser('helplinks');
  const urls = ['/help', '/faqs', ...HELP.map(([slug]) => `/help/${slug}`)];
  const hrefs = new Set();
  for (const url of urls) for (const [, href] of (await page(url)).text.matchAll(/<(?:details|a)[^>]*?href="(\/[^"]*)"/g)) hrefs.add(href.replace(/&amp;/g, '&'));
  for (const href of hrefs) {
    const [pathPart, hash] = href.split('#');
    const target = pathPart || '/';
    const asGuest = await page(target);
    assert.ok([200, 302].includes(asGuest.status), `${href} (guest) -> ${asGuest.status}`);
    if (asGuest.status === 302) assert.match(asGuest.location, /auth=login/, `${href} sends guests to sign in`);
    const asMember = await page(target, member);
    assert.equal(asMember.status, 200, `${href} (member)`);
    if (hash) assert.ok(asMember.text.includes(`id="${hash}"`), `${href}: #${hash} doesn't exist`);
  }
  assert.ok(hrefs.has('/home/settings/security') && hrefs.has('/home/settings/payout') && hrefs.has('/refund-policy'));
});

it('wallet funding answers follow the live provider (Paystack account vs one-time account numbers)', async () => {
  const flw = (await page('/help/payments-wallet')).text;
  assert.match(flw, /enter an amount between ₦1,000 and ₦20,000/);
  assert.match(flw, /Wallet top-ups currently use a one-time account number/);
  process.env.PAYMENT_PROVIDER = 'paystack';
  try {
    const ps = (await page('/help/payments-wallet')).text;
    assert.match(ps, /opened for you by our payment partner Paystack/);
    assert.match(ps, /It's a bank account number that belongs to your wallet/);
    assert.doesNotMatch(ps, /enter an amount between/);
  } finally { process.env.PAYMENT_PROVIDER = 'flutterwave'; }
  assert.match(flw, /created by our payment partner Flutterwave, for that payment only/, 'checkout transfers are Flutterwave');
  assert.match(flw, /Why does my wallet have two balances\?/);
  assert.doesNotMatch(flw, /separate Joiner and Sharer wallets/i);
});

// ---- Contact form ---------------------------------------------------------------------------------
it('a valid message is stored, linked to a signed-in sender, and admins are alerted without its text', async () => {
  const adminUser = await makeUser('admin', 'admin');
  const res = await request('POST', '/api/contact', { body: validMessage({ message: 'Plain text message that is long enough to send.' }) });
  assert.equal(res.status, 201);
  assert.equal(res.json.message, 'Your message has been sent. Our support team will review it and reply by email.');
  const { rows: [stored] } = await db.query(`SELECT * FROM contact_messages WHERE subject='Transfer not showing' AND user_id IS NULL`);
  assert.ok(stored);
  assert.equal(stored.category, 'payment');
  assert.ok(stored.ip_address);
  const { rows: alerts } = await db.query(`SELECT message, data FROM notifications WHERE user_id=$1 AND type='contact_message'`, [adminUser.id]);
  assert.ok(alerts.length >= 1);
  assert.ok(alerts.every((a) => !a.message.includes('Plain text message')));

  const member = await makeUser('sender');
  assert.equal((await request('POST', '/api/contact', { user: member, body: validMessage({ subject: 'Signed in sender' }) })).status, 201);
  const { rows: [linked] } = await db.query(`SELECT user_id FROM contact_messages WHERE subject='Signed in sender'`);
  assert.equal(linked.user_id, member.id);
});

it('each invalid field is rejected with its own message', async () => {
  const res = await request('POST', '/api/contact', { body: validMessage({
    fullName: 'A', email: 'not-an-email', category: 'billing', subject: 'Hi', message: 'Too short', reference: 'bad ref!',
  }) });
  assert.equal(res.status, 400);
  const errors = res.json.details.fieldErrors;
  for (const field of ['fullName', 'email', 'category', 'subject', 'message', 'reference']) assert.ok(errors[field], `${field} rejected`);
  assert.equal((await request('POST', '/api/contact', { body: validMessage({ extra: 'x' }) })).status, 400);   // unknown fields
});

it('bots are dropped silently: honeypot filled, or the form sent faster than a person could', async () => {
  const before = (await db.query('SELECT count(*)::int n FROM contact_messages')).rows[0].n;
  assert.equal((await request('POST', '/api/contact', { body: validMessage({ website: 'http://spam.example', subject: 'Bot one' }) })).status, 201);
  assert.equal((await request('POST', '/api/contact', { body: validMessage({ formToken: contact.formToken(), subject: 'Bot two' }) })).status, 201);
  assert.equal((await request('POST', '/api/contact', { body: validMessage({ formToken: '1700000000000.deadbeef', subject: 'Bot three' }) })).status, 201);
  assert.equal((await db.query('SELECT count(*)::int n FROM contact_messages')).rows[0].n, before);
});

it('a request without the CSRF token is refused, and a sender is limited to 5 messages an hour', async () => {
  assert.equal((await request('POST', '/api/contact', { body: validMessage(), csrf: false })).status, 403);
  const sameIp = ip();
  for (let i = 0; i < 5; i += 1) assert.equal((await request('POST', '/api/contact', { body: validMessage({ subject: `Limit ${i}` }), forwardedFor: sameIp })).status, 201);
  const sixth = await request('POST', '/api/contact', { body: validMessage({ subject: 'Limit 6' }), forwardedFor: sameIp });
  assert.equal(sixth.status, 429);
});

it('the contact page pre-fills signed-in details and a valid category from the link', async () => {
  const member = await makeUser('prefill');
  const html = (await page('/contact?category=withdrawal', member)).text;
  assert.match(html, new RegExp(`value="${member.email.replace('.', '\\.')}"`));
  assert.match(html, /<option value="withdrawal" selected>/);
  assert.doesNotMatch((await page('/contact?category=<script>')).text, /selected>/);
});

// ---- Admin inbox ---------------------------------------------------------------------------------
it('admins read messages with every typed character escaped, mark them handled, but never their own', async () => {
  const adminUser = await makeUser('inbox', 'admin');
  const otherAdmin = await makeUser('inbox2', 'admin');
  await request('POST', '/api/contact', { body: validMessage({ subject: 'Script test', message: '<script>alert("x")</script> please help me today' }) });
  const inbox = await page('/admin/messages', adminUser);
  assert.equal(inbox.status, 200);
  assert.match(inbox.text, /&lt;script&gt;alert\(&#34;x&#34;\)&lt;\/script&gt;/);
  assert.doesNotMatch(inbox.text, /<script>alert/);

  const member = await makeUser('notadmin');
  assert.equal((await page('/admin/messages', member)).status, 302);       // members are sent home

  const { rows: [msg] } = await db.query(`SELECT id FROM contact_messages WHERE subject='Script test'`);
  const done = await request('POST', `/api/admin/contact-messages/${msg.id}/status`, { user: adminUser, body: { status: 'handled' } });
  assert.equal(done.status, 200);
  const { rows: [after] } = await db.query('SELECT status, handled_by FROM contact_messages WHERE id=$1', [msg.id]);
  assert.equal(after.status, 'handled');
  assert.equal(after.handled_by, adminUser.id);

  await request('POST', '/api/contact', { user: otherAdmin, body: validMessage({ subject: 'Own message' }) });
  const { rows: [own] } = await db.query(`SELECT id FROM contact_messages WHERE subject='Own message'`);
  const refused = await request('POST', `/api/admin/contact-messages/${own.id}/status`, { user: otherAdmin, body: { status: 'handled' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.code, 'SELF_REVIEW');
});

// ---- Report a Problem ------------------------------------------------------------------------------
it('Report a Problem lists only the signed-in member\'s own subscriptions', async () => {
  const sharer = await makeUser('sharer');
  const ada = await makeUser('ada');
  const bola = await makeUser('bola');
  const adaSeat = await joinedSeat(ada, sharer, `AdaService ${uid()}`);
  const bolaSeat = await joinedSeat(bola, sharer, `BolaService ${uid()}`);
  const html = (await page('/home/report-problem', ada)).text;
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.ok(html.includes(`href="/home/subs/${adaSeat}"`));
  assert.ok(!html.includes(`/home/subs/${bolaSeat}`));
  assert.doesNotMatch(html, /BolaService/);
});

test('information pages have no search; legal pages have the Contents dropdown and its script', async (t) => {
  if (!available) return t.skip('PostgreSQL not available');
  for (const url of [...PUBLIC_PAGES, '/help/subscriptions']) {
    const { text } = await page(url);
    assert.doesNotMatch(text, /site-search/, url);
    const legal = ['/terms', '/privacy', '/refund-policy'].includes(url);
    assert.equal(/data-legal-toc-toggle/.test(text), legal, url);
    if (!legal) continue;
    assert.match(text, /aria-expanded="false" aria-controls="legal-toc-list"/);
    assert.match(text, /src="\/js\/info\.js/);
    const links = [...text.match(/<ol id="legal-toc-list">[\s\S]*?<\/ol>/)[0].matchAll(/href="#([\w-]+)"/g)].map((m) => m[1]);
    for (const id of links) assert.ok(text.includes(`id="${id}"`), `${url}#${id} exists`);
  }
});

// Regression tests for the P1 fixes of the security audit of 15 December 2026 (audit/SECURITY_AUDIT_REPORT.md).
// Each test names its finding. Runs the real app on a throwaway database; skipped without PostgreSQL.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./support/appHarness').createHarness('auditfix');

test.before(h.start);
test.after(h.stop);
const it = (name, fn) => test(name, async (t) => (h.available ? fn(t) : t.skip('PostgreSQL not available')));
const PAID = 550000;                                   // ₦5,000 seat + 10% fee
const report = (seat, body) => h.call('POST', `/api/memberships/${seat.id}/report-access`, { user: seat.joiner, body: { reason: 'lost_access', description: 'It stopped', ...body } });
const leave = (seat) => h.call('POST', `/api/memberships/${seat.id}/leave`, { user: seat.joiner, body: {} });
const balance = async (user) => (await h.wallet(user.id)).available_balance;
const hoursOf = (kobo, totalHours = 720) => Math.round((kobo / PAID) * totalHours);
const silentHost = (id) => h.q(`UPDATE disputes SET response_deadline=now()-interval '1 minute' WHERE id=$1`, [id]);

// ---- H-1 ---------------------------------------------------------------------------------------------
it('H-1: a backdated report refunds only the 24h before it plus the time left; the claim is kept for an admin', async () => {
  const seat = await h.join(await h.listing());
  await h.age(seat.id, 28 * 24);
  const start = (await h.seat(seat.id)).start_date;
  assert.equal((await report(seat, { startedAt: new Date(start).toISOString() })).status, 201);
  const [i] = await h.q('SELECT * FROM access_interruptions WHERE membership_id=$1', [seat.id]);
  assert.equal(+i.claimed_started_at, +start, 'what the joiner said is kept');
  await h.age(seat.id, 24.5);
  const detail = await h.call('GET', `/api/memberships/${seat.id}`, { user: seat.joiner });
  assert.equal(detail.body.leaveQuote.earlierClaim, true);
  const before = await balance(seat.joiner);
  assert.equal((await leave(seat)).status, 200);
  const hours = hoursOf(await balance(seat.joiner) - before);
  assert.ok(hours >= 72 && hours <= 73, `24h look-back + the last 2 days, got ${hours}h`);
});

it('H-1: never counts time before the joiner last said access works', async () => {
  const seat = await h.join(await h.listing());
  await h.age(seat.id, 10 * 24);
  await h.call('POST', `/api/memberships/${seat.id}/confirm-access`, { user: seat.joiner });
  await h.age(seat.id, 3);                                   // confirmed 3 hours ago
  await report(seat, { startedAt: new Date(Date.now() - 20 * 3600 * 1000).toISOString() });
  const [i] = await h.q('SELECT started_at, reported_at FROM access_interruptions WHERE membership_id=$1', [seat.id]);
  assert.ok(Math.abs((i.reported_at - i.started_at) / 3600000 - 3) < 0.05);
});

it('H-1: "never worked" counts from delivery within 72h of it, and not after', async () => {
  for (const [age, expected] of [[48, 48], [100, 24]]) {
    const seat = await h.join(await h.listing());
    await h.age(seat.id, age);
    await report(seat, { reason: 'never_received' });
    const [i] = await h.q('SELECT started_at, reported_at, claimed_started_at FROM access_interruptions WHERE membership_id=$1', [seat.id]);
    assert.ok(Math.abs((i.reported_at - i.started_at) / 3600000 - expected) < 0.05, `reported at ${age}h`);
    assert.equal(Boolean(i.claimed_started_at), age > 72);
  }
});

it('H-1: a silent host never auto-refunds an earlier claim; an admin sees it and can accept it', async () => {
  const seat = await h.join(await h.listing());
  const admin = await h.user('admin', { role: 'admin' });
  await h.age(seat.id, 20 * 24);
  const before = await balance(seat.joiner);
  const d = await h.call('POST', '/api/disputes', { user: seat.joiner, body: { membershipId: seat.id, reason: 'access_stopped',
    description: 'It has not worked since day 5 of the month', startedAt: new Date(Date.now() - 15 * 24 * 3600 * 1000).toISOString() } });
  await silentHost(d.body.id);
  await h.svc('dispute').autoResolveDue();
  assert.equal(await balance(seat.joiner), before, 'nothing paid automatically');
  assert.equal((await h.q('SELECT status FROM disputes WHERE id=$1', [d.body.id]))[0].status, 'under_review');
  assert.match((await h.call('GET', `/admin/cases/${d.body.id}`, { user: admin })).text, /Partial refund from the claimed start/);
  const decided = await h.call('POST', `/api/admin/disputes/${d.body.id}/decision`, { user: admin, body: { decision: 'partial_claimed', reason: 'The screenshots prove the date' } });
  assert.equal(decided.status, 200, decided.text);
  assert.equal(hoursOf(await balance(seat.joiner) - before), 25 * 24);
});

it('H-1: "no access" claimed long after delivery goes to a person; an on-time report still refunds by itself', async () => {
  for (const [age, status] of [[10 * 24, 'under_review'], [30, 'decided']]) {
    const seat = await h.join(await h.listing());
    await h.age(seat.id, age);
    const d = await h.svc('dispute').openDispute(seat.joiner.id, { membershipId: seat.id, reason: 'no_access', description: 'I never got any access' });
    await silentHost(d.id);
    await h.svc('dispute').autoResolveDue();
    assert.equal((await h.q('SELECT status FROM disputes WHERE id=$1', [d.id]))[0].status, status);
  }
});

// ---- H-2 ---------------------------------------------------------------------------------------------
it('H-2: leaving refunds a month paid in advance in full, and the sharer is never paid for it', async () => {
  const listing = await h.listing();
  const seat = await h.join(listing);
  await h.age(seat.id, 20 * 24);
  await h.svc('wallet').renewWithWallet(seat.joiner.id, seat.id);
  await report(seat);
  await h.age(seat.id, 25);
  const detail = await h.call('GET', `/api/memberships/${seat.id}`, { user: seat.joiner });
  const before = await balance(seat.joiner);
  const left = await leave(seat);
  const back = await balance(seat.joiner) - before;
  assert.equal(back, detail.body.leaveQuote.amount + PAID);
  assert.equal(detail.body.leaveQuote.prepaidAmount, PAID, 'the joiner is told before choosing');
  assert.deepEqual(left.body.prepaidRefunds.map((r) => r.amount), [PAID]);
  const owner = await h.wallet(listing.owner.id);
  await h.age(seat.id, 80 * 24);
  await h.svc('payout').evaluateFundsRelease();
  const after = await h.wallet(listing.owner.id);
  assert.equal(after.earnings_balance, owner.pending_balance, 'only the served part of the first month');
  assert.equal(after.pending_balance, 0);
  assert.ok(after.earnings_balance < 500000);
});

it('H-2: a full case refund gives back later paid months too', async () => {
  const seat = await h.join(await h.listing());
  const admin = await h.user('admin', { role: 'admin' });
  await h.age(seat.id, 5 * 24);
  await h.svc('wallet').renewWithWallet(seat.joiner.id, seat.id);
  const before = await balance(seat.joiner);
  const d = await h.svc('dispute').openDispute(seat.joiner.id, { membershipId: seat.id, reason: 'access_stopped', description: 'The host removed me' });
  await h.call('POST', `/api/admin/disputes/${d.id}/decision`, { user: admin, body: { decision: 'full', reason: 'The host confirmed it' } });
  assert.equal(await balance(seat.joiner) - before, 2 * PAID);
  assert.equal((await h.seat(seat.id)).status, 'refunded');
});

it('H-2: a month that began after the seat ended is never released, even if its refund is missing', async () => {
  const listing = await h.listing();
  const seat = await h.join(listing);
  await h.q(`UPDATE memberships SET status='left', cancelled_at=now()-interval '90 days' WHERE id=$1`, [seat.id]);
  await h.q(`UPDATE protected_funds SET period_start=now()-interval '60 days', release_eligible_at=now()-interval '1 day' WHERE membership_id=$1`, [seat.id]);
  await h.svc('payout').evaluateFundsRelease();
  assert.equal((await h.wallet(listing.owner.id)).earnings_balance, 0);
});

// ---- M-1 ---------------------------------------------------------------------------------------------
it('M-1: refunds use the real length of the plan', async () => {
  for (const days of [7, 30, 90, 365]) {
    const seat = await h.join(await h.listing({ days }));
    await h.age(seat.id, (days - 4) * 24);
    await report(seat);
    await h.age(seat.id, 25);
    const before = await balance(seat.joiner);
    await leave(seat);
    const hours = hoursOf(await balance(seat.joiner) - before, days * 24);
    assert.ok(Math.abs(hours - 96) <= 1, `${days}-day plan: the last 4 days, got ${hours}h`);
  }
  const week = await h.join(await h.listing({ days: 7 }));
  await report(week, { reason: 'never_received' });
  await h.age(week.id, 25);
  const before = await balance(week.joiner);
  await leave(week);
  assert.equal(await balance(week.joiner) - before, PAID, 'a 7-day seat that never worked is refunded in full');
});

// ---- M-2 ---------------------------------------------------------------------------------------------
it('M-2: a full refund decided after a rejected proposal is really paid; a waiting proposal must be answered first', async () => {
  const seat = await h.join(await h.listing({ price: 2000000 }));
  const admin = await h.user('admin', { role: 'admin' });
  const decide = (decision) => h.call('POST', `/api/admin/disputes/${d.id}/decision`, { user: admin, body: { decision, reason: 'The joiner is right' } });
  await h.age(seat.id, 24);
  const d = await h.svc('dispute').openDispute(seat.joiner.id, { membershipId: seat.id, reason: 'no_access', description: 'It never worked for me' });
  await silentHost(d.id);
  await h.svc('dispute').autoResolveDue();
  const [proposal] = await h.q('SELECT id, status FROM refunds WHERE dispute_id=$1', [d.id]);
  assert.equal(proposal.status, 'pending_admin');
  assert.equal((await decide('full')).body.code, 'REFUND_PENDING');
  await h.call('POST', `/api/admin/refunds/${proposal.id}/reject`, { user: admin, body: { reason: 'Checking it by hand' } });
  const before = await balance(seat.joiner);
  assert.equal((await decide('full')).status, 200);
  assert.equal(await balance(seat.joiner) - before, 2200000);
  const [made] = await h.q('SELECT refund_amount FROM dispute_decisions WHERE dispute_id=$1 ORDER BY created_at DESC LIMIT 1', [d.id]);
  assert.equal(made.refund_amount, 2200000, 'recorded = paid');
});

it('M-2: repeating a partial decision on appeal never pays it twice', async () => {
  const seat = await h.join(await h.listing());
  const [a, b] = [await h.user('admin', { role: 'admin' }), await h.user('admin', { role: 'admin' })];
  await h.age(seat.id, 15 * 24);
  const d = await h.svc('dispute').openDispute(seat.joiner.id, { membershipId: seat.id, reason: 'access_stopped', description: 'It stopped today' });
  const decide = (admin) => h.call('POST', `/api/admin/disputes/${d.id}/decision`, { user: admin, body: { decision: 'partial', reason: 'Half the month was lost' } });
  assert.equal((await decide(a)).status, 200);
  const after = await balance(seat.joiner);
  assert.equal((await h.call('POST', `/api/disputes/${d.id}/appeal`, { user: seat.joiner, body: { reason: 'I want more than this' } })).status, 200);
  assert.equal((await decide(b)).status, 200);
  assert.equal(await balance(seat.joiner), after);
});

// ---- M-3 ---------------------------------------------------------------------------------------------
it('M-3: an admin hold survives a partial refund until an admin lifts it', async () => {
  const listing = await h.listing();
  const seat = await h.join(listing);
  const admin = await h.user('admin', { role: 'admin' });
  await h.age(seat.id, 15 * 24);
  const [f] = await h.q('SELECT id FROM protected_funds WHERE membership_id=$1', [seat.id]);
  await h.svc('payout').holdFund(admin.id, f.id, 'Suspected fraud');
  await report(seat);
  await h.age(seat.id, 25);
  await leave(seat);
  await h.age(seat.id, 40 * 24);
  await h.svc('payout').evaluateFundsRelease();
  assert.equal((await h.q('SELECT status FROM protected_funds WHERE id=$1', [f.id]))[0].status, 'on_hold');
  assert.equal((await h.wallet(listing.owner.id)).earnings_balance, 0);
  await h.svc('payout').unholdFund(admin.id, f.id, 'Checked, all fine');
  await h.svc('payout').evaluateFundsRelease();
  assert.ok((await h.wallet(listing.owner.id)).earnings_balance > 0);
});

// ---- M-4 ---------------------------------------------------------------------------------------------
it('M-4: suspending a sharer stops sales and renewals; reactivating leaves offers paused until an admin resumes them', async () => {
  const listing = await h.listing();
  const seat = await h.join(listing);
  const admin = await h.user('admin', { role: 'admin' });
  const setStatus = (action) => h.call('PATCH', `/api/admin/members/${listing.owner.id}/status`, { user: admin, body: { action, reason: 'Fraud reports' } });
  const buyer = await h.user('buyer', { balance: 5000000 });
  const buy = () => h.call('POST', '/api/wallet/pay', { user: buyer, body: { subscriptionId: listing.id, termsAccepted: true } });
  const listed = async () => (await h.call('GET', '/api/subscriptions?limit=200')).body.some((l) => l.id === listing.id);
  const resume = () => h.call('PATCH', `/api/admin/listings/${listing.id}`, { user: admin, body: { status: 'active' } });
  assert.equal(await listed(), true);
  assert.equal((await setStatus('suspend')).body.pausedOffers, 1);
  assert.equal(await listed(), false);
  assert.equal((await buy()).status, 409);
  assert.equal((await resume()).body.code, 'OWNER_SUSPENDED');
  // Even if an offer were somehow still active, an inactive owner can't sell or renew.
  await h.q(`UPDATE subscriptions SET status='active' WHERE id=$1`, [listing.id]);
  assert.equal(await listed(), false);
  assert.equal((await h.call('GET', `/api/subscriptions/${listing.id}`)).status, 404);
  assert.equal((await buy()).body.code, 'SHARER_UNAVAILABLE');
  assert.equal((await h.call('POST', `/api/memberships/${seat.id}/renew`, { user: seat.joiner, body: { method: 'wallet' } })).body.code, 'SHARER_UNAVAILABLE');
  await h.q(`UPDATE subscriptions SET status='paused' WHERE id=$1`, [listing.id]);
  await setStatus('reactivate');
  assert.equal(await listed(), false, 'never resumes by itself');
  assert.equal((await resume()).status, 200);
  assert.equal(await listed(), true);
  assert.equal((await h.q('SELECT paused_reason FROM subscriptions WHERE id=$1', [listing.id]))[0].paused_reason, null);
  assert.equal((await buy()).status, 201);
});

// ---- M-5 ---------------------------------------------------------------------------------------------
it('M-5: after an email change the old Google identity no longer opens the account; the new one links again', async () => {
  const google = require('../src/services/googleAuthService');
  const [oldEmail, newEmail, subject] = [`old-${h.id()}@gmail.com`, `new-${h.id()}@gmail.com`, `g-${h.id()}`];
  const u = await google.findOrCreateGoogleUser({ subject, email: oldEmail, firstName: 'Ada', lastName: 'Obi' });
  const token = crypto.randomBytes(32).toString('hex');
  await h.q(`INSERT INTO email_change_requests(user_id,new_email,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')`,
    [u.id, newEmail, crypto.createHash('sha256').update(token).digest('hex')]);
  assert.equal((await h.svc('settings').completeEmailChange(token)).state, 'changed');
  assert.notEqual((await google.findOrCreateGoogleUser({ subject, email: oldEmail, firstName: 'Ada', lastName: 'Obi' })).id, u.id);
  assert.equal((await google.findOrCreateGoogleUser({ subject: `g-${h.id()}`, email: newEmail, firstName: 'Ada', lastName: 'Obi' })).id, u.id);
});

// ---- M-6, L-5, L-6 --------------------------------------------------------------------------------------
const fakeFlutterwave = () => {
  const amounts = new Map();
  h.providers.set('api.flutterwave.com', (url, options) => {
    if (url.pathname.endsWith('/virtual-account-numbers')) {
      const b = JSON.parse(options.body);
      amounts.set(b.tx_ref, b.amount);
      return [200, { status: 'success', data: { account_number: `1${crypto.randomInt(100000000, 999999999)}`, bank_name: 'Test Bank', amount: b.amount,
        created_at: '2026-12-15 10:00:00', expiry_date: '2026-12-15 11:00:00', flw_ref: h.id(), order_ref: h.id() } }];
    }
    const ref = url.searchParams.get('tx_ref');
    if (amounts.has(ref)) return [200, { status: 'success', data: { id: crypto.randomInt(1e9), tx_ref: ref, status: 'successful', currency: 'NGN', amount: amounts.get(ref) } }];
    return [200, { status: 'success', data: { link: 'https://checkout.example/pay' } }];
  });
};

it('M-6: a renewal transfer that arrives after the seat ended goes to the payer\'s wallet, once', async () => {
  fakeFlutterwave();
  const listing = await h.listing();
  const seat = await h.join(listing);
  await h.age(seat.id, 10 * 24);
  const renewal = await h.svc('wallet').startDynamicBankTransfer(seat.joiner.id, null, null, true, { renewalMembershipId: seat.id });
  await report(seat);
  await h.age(seat.id, 25);
  await leave(seat);
  const before = await balance(seat.joiner);
  const pending = (await h.wallet(listing.owner.id)).pending_balance;
  await h.svc('payment').reconcileByReference(renewal.reference);
  await h.svc('payment').reconcileByReference(renewal.reference);
  assert.equal(await balance(seat.joiner) - before, PAID);
  assert.equal((await h.wallet(listing.owner.id)).pending_balance, pending, 'the sharer earns nothing from it');
  assert.equal((await h.seat(seat.id)).status, 'left');
});

it('L-5: at most 2 unpaid checkouts at a time, also when started together', async () => {
  fakeFlutterwave();
  const member = await h.user('member');
  const listings = [];
  for (let i = 0; i < 5; i += 1) listings.push(await h.listing({ seats: 1 }));
  const start = (l) => h.call('POST', '/api/wallet/bank-transfer', { user: member, body: { subscriptionId: l.id, termsAccepted: true } });
  const results = await Promise.all(listings.map(start));
  const open = results.filter((r) => r.status === 201);
  assert.equal(open.length, 2);
  assert.ok(results.filter((r) => r.status !== 201).every((r) => r.body.code === 'TOO_MANY_CHECKOUTS'));
  assert.equal((await h.call('POST', `/api/wallet/bank-transfer/${open[0].body.paymentId}/cancel`, { user: member })).status, 200);
  assert.equal((await start(listings[results.findIndex((r) => r.status !== 201)])).status, 201, 'cancelling one frees a place');
});

it('L-6: the hosted checkout follows SEAT_BANK_TRANSFER_ENABLED', async () => {
  fakeFlutterwave();
  const listing = await h.listing();
  process.env.SEAT_BANK_TRANSFER_ENABLED = 'false';
  try {
    for (const [url, body] of [['/api/payments/initialize', { subscriptionId: listing.id, termsAccepted: true }], [`/api/subscriptions/${listing.id}/join`, { termsAccepted: true }]]) {
      assert.equal((await h.call('POST', url, { user: await h.user('member'), body })).body.code, 'BANK_TRANSFER_DISABLED', url);
    }
  } finally { process.env.SEAT_BANK_TRANSFER_ENABLED = 'true'; }
});

// ---- M-8 ---------------------------------------------------------------------------------------------
const codeFor = async (user) => {                         // the email is captured, never sent
  let code;
  const mail = { isConfigured: () => true, sendConfirmationCode: async (_to, _name, value) => { code = value; } };
  await require('../src/services/reauthService').sendCode(user.id, 'admin_login', mail);
  return code;
};
const enter = (user, code) => h.call('POST', '/api/auth/admin-code', { user, body: { code } });

it('M-8: an admin can do nothing until the emailed code is entered, then only in that session', async () => {
  const admin = await h.user('admin', { role: 'admin', trusted: false });
  for (const url of ['/api/admin/dashboard', '/API/ADMIN/members', '/api/admin/withdrawals/export.csv', '/api/wallet', '/api/settings']) {
    const r = await h.call('GET', url, { user: admin });
    assert.deepEqual([r.status, r.body.code], [403, 'ADMIN_CODE_REQUIRED'], url);
  }
  assert.equal((await h.call('GET', '/admin/withdrawals', { user: admin })).headers.get('location'), '/home/admin-code?next=%2Fadmin%2Fwithdrawals');
  assert.equal((await h.call('GET', '/home/subs', { user: admin })).headers.get('location'), '/home/admin-code?next=%2Fhome%2Fsubs');
  const page = await h.call('GET', '/home/admin-code?next=https://evil.example', { user: admin });
  assert.equal(page.status, 200);
  assert.match(page.text, /data-next="\/admin\/dashboard"/);
  assert.ok(!page.text.includes(admin.email), 'the address is masked');

  const code = await codeFor(admin);
  assert.equal((await enter(admin, code === '111111' ? '222222' : '111111')).body.code, 'WRONG_CODE');
  assert.equal((await h.call('GET', '/api/admin/dashboard', { user: admin })).status, 403);
  assert.equal((await enter(admin, code)).status, 200);
  assert.equal((await h.call('GET', '/api/admin/dashboard', { user: admin })).status, 200);
  assert.equal((await h.call('GET', '/admin/dashboard', { user: admin })).status, 200);
  assert.equal((await h.call('GET', '/home/admin-code', { user: admin })).headers.get('location'), '/admin/dashboard');
  assert.equal((await enter(admin, code)).body.code, 'CODE_EXPIRED', 'single use');

  const sign = (sid) => require('jsonwebtoken').sign({ sub: admin.id, tokenVersion: 0, ...(sid ? { sid } : {}) }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  for (const token of [sign(crypto.randomUUID()), sign(null)]) assert.equal((await h.call('GET', '/api/admin/dashboard', { user: { token } })).status, 403, 'another sign-in needs its own code');
});

it('M-8: five wrong codes kill a code; members can\'t use the step or ask for this code elsewhere', async () => {
  const admin = await h.user('admin', { role: 'admin', trusted: false });
  const code = await codeFor(admin);
  const wrong = code === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i += 1) await enter(admin, wrong);
  assert.equal((await enter(admin, code)).body.code, 'CODE_EXPIRED');
  const member = await h.user('member');
  assert.equal((await enter(member, '123456')).status, 403);
  assert.equal((await h.call('POST', '/api/auth/admin-code/send', { user: member })).status, 403);
  assert.equal((await h.call('POST', '/api/settings/confirm/code', { user: member, body: { purpose: 'admin_login' } })).status, 400);
  assert.equal((await h.call('GET', '/api/wallet', { user: member })).status, 200, 'members are not affected');
});

// ---- M-9 ---------------------------------------------------------------------------------------------
it('M-9: TRUST_PROXY_HOPS is validated, and an admin can see which address the app uses', async () => {
  const { trustProxyHops } = require('../src/config/environment');
  assert.equal(trustProxyHops({}), 1);
  assert.equal(trustProxyHops({ TRUST_PROXY_HOPS: '2' }), 2);
  for (const bad of ['true', '-1', '1.5', '10']) assert.throws(() => trustProxyHops({ TRUST_PROXY_HOPS: bad }), /TRUST_PROXY_HOPS/);
  const admin = await h.user('admin', { role: 'admin' });
  const { body } = await h.call('GET', '/api/admin/client-ip', { user: admin, ip: '198.51.100.7, 172.68.1.1' });
  assert.equal(body.addressUsed, '172.68.1.1');
  assert.deepEqual(body.chain[0], { address: '198.51.100.7', hopsToUseIt: 2 });
  assert.equal((await h.call('GET', '/api/admin/client-ip', { user: await h.user('member') })).status, 403);
});

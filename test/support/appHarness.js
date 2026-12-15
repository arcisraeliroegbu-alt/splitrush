// Test harness: the real Express app on a THROWAWAY PostgreSQL database built from db/schema.sql (dropped by
// stop()). Payment providers are faked through h.providers (host -> handler); anything else outside this
// machine answers 404, so nothing real is ever called. h.available is false when PostgreSQL isn't reachable.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || process.env.DATABASE_URL;

function createHarness(name) {
  const dbName = `splitrush_${name}_${crypto.randomBytes(4).toString('hex')}`;
  const h = { available: Boolean(ADMIN_URL), providers: new Map(), id: () => crypto.randomBytes(4).toString('hex') };
  const realFetch = global.fetch;
  const asAdmin = async (sql) => {
    const c = new Client({ connectionString: ADMIN_URL });
    await c.connect();
    try { await c.query(sql); } finally { await c.end(); }
  };

  h.start = async () => {
    if (!h.available) return;
    try { await asAdmin(`CREATE DATABASE ${dbName}`); } catch (error) {
      h.available = false;
      console.warn(`[${name}] skipped: ${error.message}`);
      return;
    }
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    for (const key of ['RESEND_API_KEY', 'SENTRY_DSN', 'DEV_SHOW_EMAIL_CODES', 'PAYSTACK_SECRET_KEY', 'PAYSTACK_DVA_PREFERRED_BANK']) delete process.env[key];
    Object.assign(process.env, {
      DATABASE_URL: url.toString(), JWT_SECRET: 'test-jwt-secret', FLW_SECRET_KEY: 'test-secret', FLW_SECRET_HASH: 'test-hash',
      APP_URL: 'http://localhost', RUN_JOBS: 'false', PAYMENT_PROVIDER: 'flutterwave', WALLET_CHECKOUT_ENABLED: 'true',
      SEAT_BANK_TRANSFER_ENABLED: 'true', PAYOUTS_ENABLED: 'true',
      SUBSCRIPTION_CREDENTIALS_KEY: crypto.randomBytes(32).toString('base64'), SUBSCRIPTION_CREDENTIALS_KEY_VERSION: '1',
    });
    const schema = new Client({ connectionString: process.env.DATABASE_URL });
    await schema.connect();
    await schema.query(fs.readFileSync(path.join(__dirname, '..', '..', 'db', 'schema.sql'), 'utf8'));
    await schema.end();
    global.fetch = async (target, options) => {
      const u = new URL(String(target));
      if (u.hostname === '127.0.0.1') return realFetch(target, options);
      const [status, body] = (h.providers.get(u.hostname) || (() => [404, { status: 'error' }]))(u, options || {});
      return { ok: status < 300, status, json: async () => body };
    };
    h.db = require('../../src/config/database');
    h.q = async (sql, params) => (await h.db.query(sql, params)).rows;
    h.svc = (n) => require(`../../src/services/${n}Service`);
    const app = require('../../src/app');
    await new Promise((resolve) => { h.server = app.listen(0, '127.0.0.1', resolve); });
    h.base = `http://127.0.0.1:${h.server.address().port}`;
  };

  h.stop = async () => {
    global.fetch = realFetch;
    if (h.server) { h.server.closeAllConnections(); await new Promise((resolve) => h.server.close(resolve)); }
    if (h.db) await h.db.pool.end();
    if (h.available) await asAdmin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
  };

  // ---- Requests ---------------------------------------------------------------------------------------
  h.call = async (method, url, { user, body, ip, headers = {} } = {}) => {
    const csrf = crypto.randomBytes(24).toString('hex');
    const response = await fetch(`${h.base}${url}`, {
      method,
      redirect: 'manual',
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Idempotency-Key': crypto.randomUUID(),
        'X-Forwarded-For': ip || `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`,
        Cookie: [`csrf_token=${csrf}`, user && `token=${user.token}`].filter(Boolean).join('; '), ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, headers: response.headers, body: json, text };
  };

  // ---- Records ----------------------------------------------------------------------------------------
  // Admins get a session that already passed the emailed-code step unless trusted is false.
  h.user = async (label = 'user', { role = 'user', balance = 0, tier = 'established', trusted = true } = {}) => {
    const [u] = await h.q(
      `INSERT INTO users(email,username,full_name,first_name,last_name,role,email_verified,phone)
       VALUES ($1,$2,$3,$4,'Tester',$5,true,$6) RETURNING id, email, role, token_version`,
      [`${label}-${h.id()}@example.com`, `${label}_${h.id()}`, `${label} Tester`, label, role, `+23480${crypto.randomInt(10000000, 99999999)}`]);
    await h.q('INSERT INTO wallets(user_id, available_balance) VALUES ($1,$2)', [u.id, balance]);
    await h.q(`INSERT INTO owner_profiles(user_id,trust_tier,verification_status) VALUES ($1,$2,'verified')`, [u.id, tier]);
    u.sid = crypto.randomUUID();
    if (role === 'admin' && trusted) await h.q(`INSERT INTO admin_sessions(sid,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')`, [u.sid, u.id]);
    u.token = require('jsonwebtoken').sign({ sub: u.id, tokenVersion: 0, sid: u.sid }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    return u;
  };
  h.listing = async ({ owner, price = 500000, seats = 3, days = 30 } = {}) => {
    const seller = owner || await h.user('owner');
    const [service] = await h.q(
      `INSERT INTO services(name,slug,status,eligibility_status,invitation_sharing_allowed) VALUES ($1,$1,'active','approved',true) RETURNING id`, [`svc-${h.id()}`]);
    const [plan] = await h.q(
      `INSERT INTO subscription_plans(service_id,name,duration_days,max_member_seats,original_price) VALUES ($1,'Plan',$2,$3,$4) RETURNING id`,
      [service.id, days, seats, price * seats]);
    const [l] = await h.q(
      `INSERT INTO subscriptions(owner_id,service_id,plan_id,title,plan_price,total_seats,status,approval_status,sharing_method)
       VALUES ($1,$2,$3,'Test plan',$4,$5,'active','approved','invitation') RETURNING id`, [seller.id, service.id, plan.id, price, seats]);
    return { id: l.id, owner: seller };
  };
  // A paid, delivered seat.
  h.join = async (listing) => {
    const joiner = await h.user('joiner', { balance: 5000000 });
    const r = await h.svc('wallet').payWithWallet(joiner.id, listing.id, undefined, true);
    await h.svc('membership').markInvitationSent(listing.owner.id, r.membershipId);
    return { joiner, id: r.membershipId };
  };
  h.seat = async (id) => (await h.q('SELECT * FROM memberships WHERE id=$1', [id]))[0];
  h.wallet = async (userId) => (await h.q('SELECT * FROM wallets WHERE user_id=$1', [userId]))[0];
  // Moves a seat, its paid periods, checks and problem reports back in time.
  h.age = async (id, hours) => {
    const i = `${hours} hours`;
    await h.q(`UPDATE memberships SET delivered_at=delivered_at-$2::interval, start_date=start_date-$2::interval, end_date=end_date-$2::interval,
                      access_confirmed_at=access_confirmed_at-$2::interval, cancelled_at=cancelled_at-$2::interval WHERE id=$1`, [id, i]);
    await h.q(`UPDATE protected_funds SET period_start=period_start-$2::interval, period_end=period_end-$2::interval,
                      release_eligible_at=release_eligible_at-$2::interval WHERE membership_id=$1`, [id, i]);
    await h.q(`UPDATE access_checks SET responded_at=responded_at-$2::interval WHERE membership_id=$1`, [id, i]);
    await h.q(`UPDATE access_interruptions SET started_at=started_at-$2::interval, claimed_started_at=claimed_started_at-$2::interval,
                      reported_at=reported_at-$2::interval, fix_deadline=fix_deadline-$2::interval WHERE membership_id=$1`, [id, i]);
  };
  return h;
}

module.exports = { createHarness };

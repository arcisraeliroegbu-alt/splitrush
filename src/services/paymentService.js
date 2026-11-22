// Payment orchestration: checkout creation, webhook processing and server-side verification.
// Golden rule: a membership is created ONLY after Flutterwave confirms the payment to the backend.
const crypto = require('crypto');
const db = require('../config/database');
const flw = require('../config/flutterwave');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { toNaira, toKobo } = require('../utils/money');
const pricing = require('./pricingService');
const seats = require('./seatService');
const ledger = require('./ledgerService');
const membership = require('./membershipService');
const refunds = require('./refundService');
const trust = require('./trustService');
const { notify } = require('./notificationService');

// If the user already has a live checkout for this listing, return it instead of creating a duplicate.
async function findOpenCheckout(userId, subscriptionId) {
  const { rows: [p] } = await db.query(
    `SELECT p.* FROM payments p JOIN seat_reservations r ON r.id = p.reservation_id
      WHERE p.user_id = $1 AND p.subscription_id = $2 AND p.status IN ('initialized','pending') AND p.checkout_link IS NOT NULL
        AND r.status IN ('active','pending_payment_hold') AND r.expires_at > now() LIMIT 1`, [userId, subscriptionId]);
  return p;
}
const checkoutResponse = (p) => ({ paymentId: p.id, reference: p.flutterwave_reference, amount: p.amount, currency: p.currency, checkoutUrl: p.checkout_link });

// Calls Flutterwave AFTER the DB transaction commits, so no row lock is held during a network call.
async function initWithProvider(payment, user) {
  try {
    const link = await flw.initializePayment({
      tx_ref: payment.flutterwave_reference,
      amount: toNaira(payment.amount),               // amount comes from OUR database row, not the browser
      currency: payment.currency,
      redirect_url: `${process.env.APP_BASE_URL}/payments/return`,
      customer: { email: user.email, name: user.full_name },
      meta: { payment_id: payment.id },
    });
    await db.query(`UPDATE payments SET status = 'pending', checkout_link = $2 WHERE id = $1`, [payment.id, link]);
    return { ...checkoutResponse({ ...payment, checkout_link: link }) };
  } catch (e) {
    await db.query(`UPDATE payments SET status = 'failed' WHERE id = $1`, [payment.id]);
    if (payment.reservation_type === 'checkout') await seats.setReservationStatus(payment.reservation_id, 'cancelled'); // release seat at once
    throw e;
  }
}

// Step 1-7 of the payment workflow (spec section 7): check, reserve, price, reference, initialise.
async function startCheckout({ userId, subscriptionId, joinRequestId }) {
  const existing = await findOpenCheckout(userId, subscriptionId);
  if (existing) return checkoutResponse(existing);

  const ctx = await db.withTransaction(async (c) => {
    const { rows: [sub] } = await c.query('SELECT approval_mode FROM subscriptions WHERE id = $1', [subscriptionId]);
    if (!sub) throw new AppError(404, 'Listing not found');
    let reservation;
    if (sub.approval_mode === 'manual') {
      // Manual listings: payment is only possible AFTER the sharer approved the request.
      if (!joinRequestId) throw new AppError(400, 'This listing requires an approved join request');
      const { rows: [jr] } = await c.query(
        `SELECT jr.status, jr.reservation_id, r.status AS r_status, r.expires_at FROM join_requests jr JOIN seat_reservations r ON r.id = jr.reservation_id
          WHERE jr.id = $1 AND jr.user_id = $2 AND jr.subscription_id = $3 FOR UPDATE OF jr`, [joinRequestId, userId, subscriptionId]);
      if (!jr || jr.status !== 'approved' || jr.r_status !== 'active' || new Date(jr.expires_at) < new Date()) {
        throw new AppError(409, 'Your approval has expired or is not valid');
      }
      reservation = { id: jr.reservation_id, type: 'payment_hold' };
    } else {
      reservation = await seats.reserveSeat(c, { subscriptionId, userId, type: 'checkout', ttlMs: C.CHECKOUT_HOLD_MS }); // row-locked seat check
    }
    const price = await pricing.getListingPrice(c, subscriptionId);        // authoritative price from the database
    const { fee, net } = pricing.breakdown(price.plan_price);
    const txRef = `SUB-${crypto.randomUUID()}`;                              // unique, unguessable reference
    const { rows: [payment] } = await c.query(
      `INSERT INTO payments(user_id, subscription_id, reservation_id, purpose, flutterwave_reference, amount, currency, platform_fee, owner_earning)
       VALUES ($1,$2,$3,'new',$4,$5,$6,$7,$8) RETURNING *`, [userId, subscriptionId, reservation.id, txRef, price.plan_price, price.currency, fee, net]);
    const { rows: [user] } = await c.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
    return { payment: { ...payment, reservation_type: reservation.type }, user };
  });
  return initWithProvider(ctx.payment, ctx.user);
}

// Manual renewal: creates a NEW order and payment. Nothing is extended until the payment is verified.
async function startRenewalCheckout({ userId, membershipId }) {
  const ctx = await db.withTransaction(async (c) => {
    const { rows: [m] } = await c.query(
      `SELECT m.*, s.status AS listing_status, sv.eligibility_status, op.trust_tier FROM memberships m
         JOIN subscriptions s ON s.id = m.subscription_id JOIN services sv ON sv.id = s.service_id JOIN owner_profiles op ON op.user_id = s.owner_id
        WHERE m.id = $1 AND m.user_id = $2 FOR UPDATE OF m`, [membershipId, userId]);
    if (!m) throw new AppError(404, 'Membership not found');
    if (!['active', 'expired', 'closed'].includes(m.status)) throw new AppError(409, 'This membership cannot be renewed right now'); // blocks disputed/refunded
    if (m.listing_status !== 'active' || m.eligibility_status !== 'approved') throw new AppError(409, 'This listing is no longer eligible for renewal');
    trust.assertCanSell(m.trust_tier);
    const { rows: [d] } = await c.query(`SELECT 1 FROM disputes WHERE membership_id = $1 AND status = ANY($2)`, [m.id, C.OPEN_DISPUTE]);
    if (d) throw new AppError(409, 'Resolve the open dispute before renewing');

    let reservation = null;
    if (new Date(m.end_date) <= new Date()) {              // already expired: the seat was released, so reserve again
      reservation = await seats.reserveSeat(c, { subscriptionId: m.subscription_id, userId, type: 'checkout' });
    }                                                     // renewing early keeps the seat the joiner already holds
    const price = await pricing.getListingPrice(c, m.subscription_id);   // CURRENT price, calculated by the server
    const { fee, net } = pricing.breakdown(price.plan_price);
    const txRef = `REN-${crypto.randomUUID()}`;
    const { rows: [ro] } = await c.query(
      `INSERT INTO renewal_orders(membership_id, user_id, amount, currency, payment_reference) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [m.id, userId, price.plan_price, price.currency, txRef]);
    const { rows: [payment] } = await c.query(
      `INSERT INTO payments(user_id, subscription_id, membership_id, reservation_id, renewal_order_id, purpose, flutterwave_reference, amount, currency, platform_fee, owner_earning)
       VALUES ($1,$2,$3,$4,$5,'renewal',$6,$7,$8,$9,$10) RETURNING *`,
      [userId, m.subscription_id, m.id, reservation ? reservation.id : null, ro.id, txRef, price.plan_price, price.currency, fee, net]);
    const { rows: [user] } = await c.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
    return { payment: { ...payment, reservation_type: reservation ? 'checkout' : 'none' }, user };
  });
  return initWithProvider(ctx.payment, ctx.user);
}

// Late-success helper: gets a seat for a payment whose reservation already lapsed. Returns null if sold out.
async function secureSeat(client, p) {
  if (p.reservation_id) {
    const { rows: [r] } = await client.query('SELECT * FROM seat_reservations WHERE id = $1 FOR UPDATE', [p.reservation_id]);
    if (r && C.LIVE_RESERVATION.includes(r.status)) return r.id;
  }
  try {
    const r = await seats.reserveSeat(client, { subscriptionId: p.subscription_id, userId: p.user_id, type: 'checkout', ttlMs: C.MIN });
    return r.id;
  } catch (e) {
    if (e instanceof AppError) return null;      // sold out / listing closed: caller issues an automatic refund
    throw e;
  }
}

// Records a VERIFIED successful payment and creates the membership/extension. Runs inside one transaction
// and is idempotent: a second call (duplicate webhook + reconcile job) changes nothing.
async function applySuccessfulPayment(client, paymentId, verified) {
  const { rows: [p] } = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
  if (!['initialized', 'pending', 'failed', 'abandoned'].includes(p.status)) return { applied: false };
  await client.query(
    `UPDATE payments SET status = 'successful', verified_at = now(), flutterwave_transaction_id = $2, processor_fee = $3 WHERE id = $1`,
    [p.id, String(verified.id), toKobo(verified.app_fee || 0)]);
  await ledger.record(client, { type: 'payment_received', refType: 'payment', refId: p.id, from: C.ACCOUNTS.PROVIDER_CLEARING, to: C.ACCOUNTS.HELD, amount: p.amount, currency: p.currency });

  const autoRefund = (reason) => refunds.createRefund(client, { paymentId: p.id, amount: p.amount, reason, status: 'approved', key: `refund:${reason}:${p.id}` });

  if (p.purpose === 'renewal') {
    const { rows: [m] } = await client.query(
      `SELECT m.end_date FROM renewal_orders ro JOIN memberships m ON m.id = ro.membership_id WHERE ro.id = $1`, [p.renewal_order_id]);
    let rid = null;
    if (new Date(m.end_date) <= new Date()) {
      rid = await secureSeat(client, p);
      if (!rid) return { applied: true, refund: await autoRefund('late_success_no_seat') };
    }
    await membership.extendFromRenewal(client, { ...p, status: 'successful' }, rid);
    return { applied: true };
  }
  const rid = await secureSeat(client, p);          // reservation may have expired while payment was uncertain
  if (!rid) {                                       // never keep money for a seat we cannot give
    await notify(client, p.user_id, 'payment_refund', 'The seat was no longer available, so your payment is being refunded in full.', {});
    return { applied: true, refund: await autoRefund('late_success_no_seat') };
  }
  await membership.activateFromPayment(client, { ...p, status: 'successful' }, rid);
  return { applied: true };
}

// Asks Flutterwave for the truth and applies it. Returns an outcome string. Used by webhook, return page and jobs.
async function reconcileByReference(txRef) {
  const { rows: [payment] } = await db.query('SELECT * FROM payments WHERE flutterwave_reference = $1', [txRef]);
  if (!payment) return 'missing';
  if (['successful', 'partially_refunded', 'refunded'].includes(payment.status)) return 'successful';

  let v;
  try { v = await flw.verifyByReference(txRef); } catch { return 'unknown'; }   // API error = UNCERTAIN, never "failed"
  if (v === null) return 'not_found';

  if (v.status === 'successful') {
    // Never trust the amount blindly: reference, kobo amount and currency must all match OUR record.
    if (v.tx_ref !== txRef || toKobo(v.amount) !== payment.amount || v.currency !== payment.currency) {
      await db.query(`UPDATE payments SET status = 'flagged', needs_manual_review = true WHERE id = $1`, [payment.id]);
      await db.query(`INSERT INTO risk_flags(subject_type, subject_id, flag_type, source) VALUES ('payment',$1,'amount_mismatch','paymentService')`, [payment.id]);
      return 'flagged';
    }
    if (payment.payment_method === 'bank_transfer' && payment.virtual_account_expiry && new Date(payment.virtual_account_expiry) < new Date()) {
      await db.query(`UPDATE payments SET status = 'flagged', needs_manual_review = true WHERE id = $1`, [payment.id]);
      await db.query(`INSERT INTO risk_flags(subject_type, subject_id, flag_type, source) VALUES ('payment',$1,'late_bank_transfer','paymentService')`, [payment.id]);
      return 'flagged';
    }
    const result = await db.withTransaction((c) => applySuccessfulPayment(c, payment.id, v));
    if (result.refund) await refunds.processRefund(result.refund.id);           // after commit
    return 'successful';
  }
  if (['failed', 'cancelled'].includes(v.status)) {
    await db.withTransaction(async (c) => {
      await c.query(`UPDATE payments SET status = 'failed' WHERE id = $1 AND status IN ('initialized','pending')`, [payment.id]);
      if (payment.renewal_order_id) await c.query(`UPDATE renewal_orders SET status = 'failed' WHERE id = $1`, [payment.renewal_order_id]);
      if (payment.reservation_id && payment.purpose === 'new') {
        const { rows: [r] } = await c.query('SELECT type FROM seat_reservations WHERE id = $1', [payment.reservation_id]);
        if (r && r.type === 'checkout') await c.query(`UPDATE seat_reservations SET status = 'cancelled' WHERE id = $1 AND status IN ('active','pending_payment_hold')`, [payment.reservation_id]);
      }
      await notify(c, payment.user_id, 'payment_failed', 'Your payment did not go through.', { paymentId: payment.id });
    });
    return 'failed';
  }
  return 'pending';
}

// Webhook handler. The body is only a HINT: we always re-verify with Flutterwave before changing anything.
async function processWebhook(event) {
  const data = event.data || {};
  const eventId = `${event.event}:${data.id || data.reference || data.tx_ref}:${data.status}`;
  // Duplicate protection: unique (provider, event id). A previously FAILED event may be retried.
  const ins = await db.query(
    `INSERT INTO webhook_events(provider, provider_event_id, event_type, payload) VALUES ('flutterwave',$1,$2,$3)
     ON CONFLICT (provider, provider_event_id) DO UPDATE SET received_at = now() WHERE webhook_events.processing_status = 'failed' RETURNING id`,
    [eventId, event.event || 'unknown', event]);
  if (!ins.rowCount) return { duplicate: true };
  try {
    if (event.event === 'charge.completed' && data.tx_ref) {
      await require('./walletService').processWalletFundingWebhook(data);
    }
    if (event.event === 'charge.completed' && data.tx_ref) await reconcileByReference(data.tx_ref);
    if (event.event === 'transfer.completed' && data.reference) {
      await require('./payoutService').handleTransferEvent(data);
      await require('./walletService').handleWithdrawalWebhook(data);
    }
    await db.query(`UPDATE webhook_events SET processing_status = 'processed', processed_at = now() WHERE id = $1`, [ins.rows[0].id]);
  } catch (e) {
    await db.query(`UPDATE webhook_events SET processing_status = 'failed' WHERE id = $1`, [ins.rows[0].id]);
    throw e;                                          // non-2xx makes Flutterwave retry
  }
  return { duplicate: false };
}

async function getStatus(userId, paymentId) {
  let { rows: [p] } = await db.query('SELECT * FROM payments WHERE id = $1 AND user_id = $2', [paymentId, userId]);
  if (!p) throw new AppError(404, 'Payment not found');
  if (['initialized', 'pending'].includes(p.status)) {   // try once to settle it right now
    await reconcileByReference(p.flutterwave_reference);
    ({ rows: [p] } = await db.query('SELECT * FROM payments WHERE id = $1', [paymentId]));
  }
  return { id: p.id, status: p.status, membershipId: p.membership_id, amount: p.amount, currency: p.currency };
}
async function getStatusByReference(userId, txRef) {
  const { rows: [p] } = await db.query('SELECT id FROM payments WHERE flutterwave_reference = $1 AND user_id = $2', [txRef, userId]);
  if (!p) return { status: 'unknown' };
  return getStatus(userId, p.id);
}

module.exports = { startCheckout, startRenewalCheckout, reconcileByReference, processWebhook, getStatus, getStatusByReference };

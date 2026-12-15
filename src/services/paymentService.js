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
const { serviceAllows, isSecretMethod } = require('../utils/accessMethods');
const membership = require('./membershipService');
const refunds = require('./refundService');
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
      redirect_url: `${(process.env.APP_URL || process.env.APP_BASE_URL).replace(/\/$/, '')}/payments/return`,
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
async function startCheckout({ userId, subscriptionId, joinRequestId, termsAccepted }) {
  if (termsAccepted !== true) throw new AppError(422, 'Accept the subscription sharing terms before continuing');
  const existing = await findOpenCheckout(userId, subscriptionId);
  if (existing) return checkoutResponse(existing);
  if (!require('./walletService').seatBankTransferEnabled()) {               // same switch as bank transfers (audit L-6)
    throw new AppError(503, 'This payment method is not available. Add money to your wallet and pay from your wallet balance.', 'BANK_TRANSFER_DISABLED');
  }

  const ctx = await db.withTransaction(async (c) => {
    const { rows: [sub] } = await c.query('SELECT approval_mode FROM subscriptions WHERE id = $1', [subscriptionId]);
    if (!sub) throw new AppError(404, 'Listing not found');
    await seats.assertCanStartCheckout(c, userId);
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
    const checkout = pricing.joinCheckoutBreakdown(price);
    const txRef = `SUB-${crypto.randomUUID()}`;                              // unique, unguessable reference
    const { rows: [payment] } = await c.query(
      `INSERT INTO payments(user_id, subscription_id, reservation_id, purpose, flutterwave_reference,
                            amount, currency, platform_fee, owner_earning, seat_price, terms_accepted_at)
       VALUES ($1,$2,$3,'new',$4,$5,$6,$7,$8,$9,now()) RETURNING *`,
      [userId, subscriptionId, reservation.id, txRef, checkout.total, price.currency,
        checkout.platformFee, checkout.ownerEarning, checkout.seatPrice]);
    const { rows: [user] } = await c.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
    return { payment: { ...payment, reservation_type: reservation.type }, user };
  });
  return initWithProvider(ctx.payment, ctx.user);
}

// Renewals are paid from the wallet or by bank transfer, priced like joining (walletService).

// Late-success helper: gets a seat for a payment whose reservation already lapsed. Returns null if sold out.
async function secureSeat(client, p) {
  if (p.reservation_id) {
    const { rows: [r] } = await client.query('SELECT * FROM seat_reservations WHERE id = $1 FOR UPDATE', [p.reservation_id]);
    if (r && C.LIVE_RESERVATION.includes(r.status)) {
      const { rows: [listing] } = await client.query(
        `SELECT s.status,s.approval_status,sv.status AS service_status,sv.eligibility_status,
                s.sharing_method,sv.credential_sharing_allowed,sv.invitation_sharing_allowed,sv.invite_link_sharing_allowed,
                s.ownership_type,ou.account_status AS owner_status,
                (sc.subscription_id IS NOT NULL) AS credentials_ready
           FROM subscriptions s JOIN services sv ON sv.id=s.service_id LEFT JOIN users ou ON ou.id=s.owner_id
           LEFT JOIN subscription_credentials sc ON sc.subscription_id=s.id
          WHERE s.id=$1`, [p.subscription_id]);
      if (listing && listing.status === 'active' && listing.approval_status === 'approved'
          && listing.service_status === 'active' && listing.eligibility_status === 'approved'
          && (listing.ownership_type !== 'member' || listing.owner_status === 'active')
          && serviceAllows(listing, listing.sharing_method)
          && (!isSecretMethod(listing.sharing_method) || listing.credentials_ready)) {
        return r.id;
      }
      return null;
    }
  }
  try {
    const r = await seats.reserveSeat(client, { subscriptionId: p.subscription_id, userId: p.user_id, type: 'checkout', ttlMs: C.MIN });
    return r.id;
  } catch (e) {
    if (e instanceof AppError) return null;      // sold out / listing closed: caller issues an automatic refund
    throw e;
  }
}


// Credits a verified payment that could not be fulfilled to the payer's wallet. The money is already
// in held customer funds (payment_received), so no ledger movement is needed beyond the wallet entry.
async function creditWalletForUnfulfilledPayment(client, p,
  message = 'The seat was no longer available, so your payment was added to your SplitRush wallet.') {
  await client.query(`INSERT INTO wallets(user_id,currency) VALUES ($1,'NGN') ON CONFLICT (user_id) DO NOTHING`, [p.user_id]);
  const { rows: [wallet] } = await client.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [p.user_id]);
  // Agreed: the ₦50,000 cap only limits top-ups, so money owed back to a customer is always credited.
  if (!wallet) return false;
  const inserted = await client.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,
                                     flutterwave_reference,description)
     VALUES ($1,$2,'refund',$3,$4,'successful',$5,'payment',$6,$7,'Seat unavailable after payment; returned to wallet')
     ON CONFLICT(reference) DO NOTHING RETURNING id`,
    [wallet.id, p.user_id, p.amount, p.currency, `REFUND-WALLET-${p.id}`, p.id, p.flutterwave_reference]);
  if (!inserted.rowCount) return true;
  await client.query('UPDATE wallets SET available_balance=available_balance+$2,updated_at=now() WHERE id=$1', [wallet.id, p.amount]);
  await client.query(`UPDATE payments SET status='refunded' WHERE id=$1`, [p.id]);
  await client.query(
    `INSERT INTO audit_logs(user_id,action,entity_type,entity_id,details) VALUES ($1,'payment.refunded_to_wallet','payment',$2,$3)`,
    [p.user_id, p.id, { amount: p.amount }]);
  await notify(client, p.user_id, 'payment_refund', message, { paymentId: p.id });
  return true;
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
      `SELECT m.end_date, m.status FROM renewal_orders ro JOIN memberships m ON m.id = ro.membership_id WHERE ro.id = $1 FOR UPDATE OF m`, [p.renewal_order_id]);
    // The seat ended (left or refunded) while this transfer was on its way: there is nothing to extend, so
    // the money goes to the payer's wallet (audit M-6).
    if (['left', 'refunded', 'cancelled_no_delivery'].includes(m.status)) {
      await client.query(`UPDATE renewal_orders SET status = 'failed' WHERE id = $1`, [p.renewal_order_id]);
      await creditWalletForUnfulfilledPayment(client, p, 'Your seat had already ended, so your renewal payment was added to your SplitRush wallet.');
      return { applied: true, walletCredit: true };
    }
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
    if (p.payment_method === 'bank_transfer') {
      // Bank transfers: return the money to the customer's SplitRush wallet (an internal, verifiable
      // operation) rather than relying on a provider refund for a transfer.
      const credited = await creditWalletForUnfulfilledPayment(client, p);
      if (credited) return { applied: true, walletCredit: true };
      await client.query(`UPDATE payments SET needs_manual_review=true WHERE id=$1`, [p.id]);
      await client.query(
        `INSERT INTO risk_flags(subject_type,subject_id,flag_type,source) VALUES ('payment',$1,'paid_no_seat_wallet_full','paymentService')`,
        [p.id]);
      await notify(client, p.user_id, 'payment_review', 'The seat was no longer available. Our team will return your payment.', { paymentId: p.id });
      return { applied: true, manualReview: true };
    }
    await notify(client, p.user_id, 'payment_refund', 'The seat was no longer available, so your payment is being refunded in full.', {});
    return { applied: true, refund: await autoRefund('late_success_no_seat') };
  }
  await membership.activateFromPayment(client, { ...p, status: 'successful' }, rid);
  return { applied: true };
}

// Asks Flutterwave for the truth and applies it. Returns an outcome string. Used by webhook, return page and jobs.
async function reconcileByReference(txRef, transactionId) {
  const { rows: [payment] } = await db.query('SELECT * FROM payments WHERE flutterwave_reference = $1', [txRef]);
  if (!payment) return 'missing';
  if (['successful', 'partially_refunded', 'refunded'].includes(payment.status)) return 'successful';
  if (payment.status === 'flagged') return 'flagged';

  let v;
  try {
    v = transactionId ? await flw.verifyByTransactionId(transactionId) : await flw.verifyByReference(txRef);
  } catch { return 'unknown'; }   // API error = UNCERTAIN, never "failed"
  if (v === null) return 'not_found';

  if (v.status === 'successful') {
    // Never trust the amount blindly: reference, kobo amount and currency must all match OUR record.
    // For bank transfers, Flutterwave's quoted amount (which can include its fee) is also accepted.
    const paid = toKobo(v.amount);
    const amountOk = paid === Number(payment.amount)
      || (payment.payment_method === 'bank_transfer' && payment.virtual_account_amount != null
        && paid === Number(payment.virtual_account_amount));
    if (v.tx_ref !== txRef || !amountOk || v.currency !== payment.currency) {
      // Held for an admin (Admin → Payouts & refunds → Transfers held for review), who credits it to the
      // payer's wallet or records that it was returned. The customer is told straight away.
      await db.withTransaction(async (c) => {
        const flagged = await c.query(
          `UPDATE payments SET status = 'flagged', needs_manual_review = true, received_amount = $2
            WHERE id = $1 AND status NOT IN ('flagged','successful','partially_refunded','refunded') RETURNING id`,
          [payment.id, Number.isSafeInteger(paid) && paid >= 0 ? paid : null]);
        if (!flagged.rowCount) return;
        await c.query(`INSERT INTO risk_flags(subject_type, subject_id, flag_type, source) VALUES ('payment',$1,'amount_mismatch','paymentService')`, [payment.id]);
        await notify(c, payment.user_id, 'payment_review',
          'We received a bank transfer that does not match your checkout. Our team will review it and add it to your SplitRush wallet or contact you.',
          { paymentId: payment.id });
      });
      return 'flagged';
    }
    // A matching transfer that arrives after expiry or after the customer cancelled is still applied:
    // applySuccessfulPayment gives the seat if one is free, otherwise returns the money to the wallet.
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
     ON CONFLICT (provider, provider_event_id) DO UPDATE SET received_at = now(), attempts = webhook_events.attempts + 1
       WHERE webhook_events.processing_status = 'failed' RETURNING id`,
    [eventId, event.event || 'unknown', event]);
  if (!ins.rowCount) return { duplicate: true };
  try {
    const wallet = require('./walletService');
    if (event.event === 'charge.completed' && data.tx_ref) {
      await wallet.processWalletFundingWebhook(data);
      await reconcileByReference(data.tx_ref, data.id);
    }
    if (event.event === 'transfer.completed' && data.reference) {
      await wallet.handleSubaccountTransferEvent(data);  // dedicated-account deposits and their sweeps
      // Withdrawals are Paystack transfers now (withdrawalService); Flutterwave sends none.
    }
    await db.query(`UPDATE webhook_events SET processing_status = 'processed', processed_at = now(), last_error = NULL WHERE id = $1`, [ins.rows[0].id]);
  } catch (e) {
    require('../monitoring').captureError(e, { area: 'webhook', provider: 'flutterwave', event_type: event.event || 'unknown', webhook_event_id: ins.rows[0].id });
    await db.query(`UPDATE webhook_events SET processing_status = 'failed', last_error = $2 WHERE id = $1`,
      [ins.rows[0].id, String(e.code || e.message).slice(0, 300)]);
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

module.exports = { startCheckout, reconcileByReference, processWebhook, getStatus, getStatusByReference };

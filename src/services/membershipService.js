// Membership lifecycle: activation after VERIFIED payment, invitations, access confirmation,
// interruptions, cancellation, renewal extension and expiry.
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const ledger = require('./ledgerService');
const trust = require('./trustService');
const refunds = require('./refundService');
const { notify } = require('./notificationService');

// Creates the protected-funds record + ledger entries for one paid period.
async function createProtectedFunds(client, { payment, membershipId, ownerId, periodStart, periodEnd }) {
  const limits = await trust.getLimits(client, ownerId);
  // Release date = period end + 48h dispute window + any new-sharer holdback.
  const releaseAt = new Date(+periodEnd + C.FINAL_WINDOW_MS + limits.holdbackDays * 24 * C.HOUR);
  await client.query(
    `INSERT INTO protected_funds(payment_id, membership_id, owner_id, gross_amount, platform_fee, owner_amount, currency, period_start, period_end, release_eligible_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [payment.id, membershipId, ownerId, payment.amount, payment.platform_fee, payment.owner_earning, payment.currency, periodStart, periodEnd, releaseAt]);
  const R = C.ACCOUNTS;
  await ledger.record(client, { type: 'earning_held', refType: 'payment', refId: payment.id, from: R.HELD, to: R.SHARER_PAYABLE, amount: payment.owner_earning, currency: payment.currency });
  await ledger.record(client, { type: 'commission', refType: 'payment', refId: payment.id, from: R.HELD, to: R.PLATFORM_REVENUE, amount: payment.platform_fee, currency: payment.currency });
  await client.query(`INSERT INTO wallets(user_id,currency) VALUES ($1,'NGN') ON CONFLICT(user_id) DO NOTHING`, [ownerId]);
  await client.query(
    `UPDATE wallets SET pending_balance=pending_balance+$2,updated_at=now() WHERE user_id=$1`,
    [ownerId, payment.owner_earning]);
  await client.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
     VALUES ((SELECT id FROM wallets WHERE user_id=$1),$1,'earning_pending',$2,'NGN','pending',$3,'payment',$4,'Sharer earning pending settlement')
     ON CONFLICT(reference) DO NOTHING`,
    [ownerId, payment.owner_earning, `EARN-PENDING-${payment.id}`, payment.id]);
}

// Called ONLY from the verified-payment path. Turns a reservation into a membership.
async function activateFromPayment(client, payment, reservationId) {
  const { rows: [sub] } = await client.query('SELECT owner_id, title FROM subscriptions WHERE id = $1', [payment.subscription_id]);
  const now = new Date();
  const end = new Date(+now + C.MEMBERSHIP_MS);
  const { rows: [m] } = await client.query(
    `INSERT INTO memberships(subscription_id, user_id, sharer_id, payment_id, status, fulfilment_status, start_date, end_date, invitation_deadline)
     VALUES ($1,$2,$3,$4,'pending_invitation','awaiting_invitation',$5,$6,$7) RETURNING *`,
    [payment.subscription_id, payment.user_id, sub.owner_id, payment.id, now, end, new Date(+now + C.INVITATION_DEADLINE_MS)]);
  await client.query('UPDATE payments SET membership_id = $2 WHERE id = $1', [payment.id, m.id]);
  await client.query(`UPDATE seat_reservations SET status = 'converted' WHERE id = $1`, [reservationId]);
  await client.query(`UPDATE join_requests SET status = 'paid' WHERE reservation_id = $1`, [reservationId]);
  await client.query('INSERT INTO invitations(membership_id) VALUES ($1)', [m.id]);
  await createProtectedFunds(client, { payment, membershipId: m.id, ownerId: sub.owner_id, periodStart: now, periodEnd: end });
  await notify(client, sub.owner_id, 'invite_required', `Payment received for "${sub.title}". Send the invitation within 6 hours.`, { membershipId: m.id });
  await notify(client, payment.user_id, 'payment_success', 'Payment verified. Your invitation is on its way.', { membershipId: m.id });
  return m;
}

// Extends an existing membership after a VERIFIED renewal payment (clicking Renew alone never does this).
async function extendFromRenewal(client, payment, reservationId) {
  const { rows: [ro] } = await client.query('SELECT * FROM renewal_orders WHERE id = $1 FOR UPDATE', [payment.renewal_order_id]);
  const { rows: [m] } = await client.query('SELECT * FROM memberships WHERE id = $1 FOR UPDATE', [ro.membership_id]);
  const now = new Date();
  const live = new Date(m.end_date) > now;
  // Renewed early: new 30 days start right after current expiry. Renewed late: start now.
  const periodStart = live ? new Date(m.end_date) : now;
  const periodEnd = new Date(+periodStart + C.MEMBERSHIP_MS);
  await client.query(
    `UPDATE memberships SET end_date = $2, start_date = CASE WHEN $3 THEN start_date ELSE $4 END,
            status = CASE WHEN status IN ('expired','closed') THEN 'active' ELSE status END, updated_at = now() WHERE id = $1`,
    [m.id, periodEnd, live, now]);
  await client.query(`UPDATE renewal_orders SET status = 'paid', paid_at = now() WHERE id = $1`, [ro.id]);
  await client.query('UPDATE payments SET membership_id = $2 WHERE id = $1', [payment.id, m.id]);
  if (reservationId) await client.query(`UPDATE seat_reservations SET status = 'converted' WHERE id = $1`, [reservationId]);
  await createProtectedFunds(client, { payment, membershipId: m.id, ownerId: m.sharer_id, periodStart, periodEnd });
  await notify(client, m.user_id, 'renewal_success', 'Renewal confirmed.', { membershipId: m.id });
  return m;
}

const loadMembership = async (c, id, col, userId) => {
  const { rows: [m] } = await c.query(`SELECT * FROM memberships WHERE id = $1 AND ${col} = $2 FOR UPDATE`, [id, userId]);
  if (!m) throw new AppError(404, 'Membership not found');
  return m;
};

async function listForUser(userId) {
  const { rows } = await db.query(
    `SELECT m.*, s.title, (m.user_id = $1) AS as_joiner FROM memberships m JOIN subscriptions s ON s.id = m.subscription_id
      WHERE m.user_id = $1 OR m.sharer_id = $1 ORDER BY m.created_at DESC`, [userId]);
  return rows;
}

// Sharer marks the invitation as sent (starts the joiner's 24h confirmation window).
async function markInvitationSent(sharerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'sharer_id', sharerId);
    if (m.status !== 'pending_invitation') throw new AppError(409, 'Invitation can no longer be sent for this membership');
    await c.query(`UPDATE memberships SET status = 'active', fulfilment_status = 'invited', invitation_sent_at = now(), updated_at = now() WHERE id = $1`, [m.id]);
    await c.query(`UPDATE invitations SET invitation_status = 'sent', sent_at = now() WHERE membership_id = $1`, [m.id]);
    await notify(c, m.user_id, 'invitation_sent', 'Your invitation was sent. Please confirm access within 24 hours.', { membershipId: m.id });
    return { id: m.id, status: 'active' };
  });
}

// Joiner confirms access works. If the sharer delivered late, the 30 days start now (spec 8.2).
async function confirmAccess(joinerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    if (!m.invitation_sent_at) throw new AppError(409, 'No invitation has been sent yet');
    let { start_date: start, end_date: end } = m;
    if (!m.access_confirmed_at && new Date(m.invitation_sent_at) > new Date(m.invitation_deadline)) {
      const newEnd = new Date(Date.now() + C.MEMBERSHIP_MS);
      // Shift the protected-funds period by the same amount so release dates stay correct.
      await c.query(
        `UPDATE protected_funds SET period_start = now(), period_end = $2, release_eligible_at = release_eligible_at + ($2::timestamptz - period_end)
          WHERE membership_id = $1 AND payment_id = $3`, [m.id, newEnd, m.payment_id]);
      start = new Date(); end = newEnd;
    }
    await c.query(
      `UPDATE memberships SET access_confirmed_at = COALESCE(access_confirmed_at, now()), fulfilment_status = 'access_confirmed', start_date = $2, end_date = $3, updated_at = now() WHERE id = $1`,
      [m.id, start, end]);
    await c.query(`INSERT INTO access_checks(membership_id, check_type, due_at, response, responded_at) VALUES ($1,'initial',now(),'yes',now()) ON CONFLICT DO NOTHING`, [m.id]);
    return { id: m.id, accessConfirmed: true };
  });
}

// Records an interruption with exact timestamps (the evidence refunds are calculated from).
async function recordInterruption(c, m, { description, startedAt, source = 'joiner_report' }) {
  const now = new Date();
  let started = startedAt ? new Date(startedAt) : now;
  if (started > now) started = now;                              // cannot start in the future
  if (started < new Date(m.start_date)) started = new Date(m.start_date);
  const { rows: [open] } = await c.query('SELECT id FROM access_interruptions WHERE membership_id = $1 AND restored_at IS NULL LIMIT 1', [m.id]);
  if (!open) {
    await c.query(`INSERT INTO access_interruptions(membership_id, started_at, source, description) VALUES ($1,$2,$3,$4)`, [m.id, started, source, description || null]);
  }
  await c.query(`UPDATE memberships SET fulfilment_status = 'interrupted', updated_at = now() WHERE id = $1`, [m.id]);
  await notify(c, m.sharer_id, 'access_problem', 'A member reported an access problem. Please restore access within 24 hours.', { membershipId: m.id });
}

async function reportAccess(joinerId, membershipId, body) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    await recordInterruption(c, m, body);
    return { id: m.id, fulfilment_status: 'interrupted', fixWindowHours: 24 };
  });
}

// Sharer says access is restored (closes the open interruption; joiner is asked to confirm).
async function markAccessRestored(sharerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'sharer_id', sharerId);
    await c.query('UPDATE access_interruptions SET restored_at = now() WHERE membership_id = $1 AND restored_at IS NULL', [m.id]);
    await c.query(`UPDATE memberships SET fulfilment_status = 'restored', updated_at = now() WHERE id = $1`, [m.id]);
    await notify(c, m.user_id, 'access_restored', 'The sharer says access is restored. Please confirm.', { membershipId: m.id });
    return { id: m.id, fulfilment_status: 'restored' };
  });
}

// Pulse-check answer (day 10 / day 20 / expiry). "No" opens an interruption.
async function answerAccessCheck(joinerId, membershipId, { checkType, response }) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    const upd = await c.query(
      `UPDATE access_checks SET response = $3, responded_at = now() WHERE membership_id = $1 AND check_type = $2 AND response IS NULL`, [m.id, checkType, response]);
    if (!upd.rowCount) throw new AppError(404, 'No pending access check of that type');
    if (response === 'no') await recordInterruption(c, m, { source: 'pulse_check', description: `Reported at ${checkType} check` });
    return { id: m.id, recorded: response };
  });
}

// Voluntary cancellation: NO refund, access continues, sharer earnings untouched.
async function cancelVoluntary(joinerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    await c.query('UPDATE memberships SET cancelled_at = COALESCE(cancelled_at, now()), updated_at = now() WHERE id = $1', [m.id]);
    return { id: m.id, refund: false, accessUntil: m.end_date, message: 'No refund applies. Your access continues until the expiry date.' };
  });
}

// Sharer missed the 6h invitation deadline: joiner takes an AUTOMATIC full refund and the sharer gets a strike.
async function cancelNoDelivery(joinerId, membershipId) {
  const refund = await db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    if (m.status !== 'pending_invitation' || new Date(m.invitation_deadline) > new Date()) {
      throw new AppError(409, 'Automatic refund is only available after the invitation deadline passes');
    }
    const r = await refunds.createRefund(c, { paymentId: m.payment_id, membershipId: m.id, amount: Number.MAX_SAFE_INTEGER, reason: 'no_delivery', requestedBy: joinerId, status: 'approved', key: `refund:no_delivery:${m.id}` });
    await c.query(`UPDATE memberships SET status = 'cancelled_no_delivery', fulfilment_status = 'failed', cancelled_at = now(), updated_at = now() WHERE id = $1`, [m.id]);
    await trust.issueStrike(c, m.sharer_id, null, 'Invitation not delivered within 6 hours');
    await notify(c, m.sharer_id, 'strike', 'A strike was recorded: invitation not delivered in time.', { membershipId: m.id });
    return r;
  });
  if (refund) await refunds.processRefund(refund.id); // after commit: contact Flutterwave
  return { refundId: refund && refund.id, status: 'refund_started' };
}

// ---- Scheduled-job helpers ----
async function expireDue() {
  const { rows } = await db.query(`UPDATE memberships SET status = 'expired', updated_at = now() WHERE status = 'active' AND end_date <= now() RETURNING id, user_id`);
  for (const m of rows) await notify(db, m.user_id, 'membership_expired', 'Your membership has expired. You have 48 hours to report any unresolved access problem.', { membershipId: m.id });
  // After the 48h window with no open dispute, the membership is closed (counts toward sharer completions).
  await db.query(
    `UPDATE memberships m SET status = 'closed', updated_at = now()
      WHERE m.status = 'expired' AND m.end_date + interval '48 hours' <= now()
        AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.membership_id = m.id AND d.status = ANY($1))`, [C.OPEN_DISPUTE]);
}

async function sendAccessPulses() {
  // Day-10 and day-20 prompts for active memberships.
  for (const [type, days] of [['day10', 10], ['day20', 20]]) {
    const { rows } = await db.query(
      `INSERT INTO access_checks(membership_id, check_type, due_at)
       SELECT id, $1, start_date + ($2 || ' days')::interval FROM memberships
        WHERE status = 'active' AND start_date + ($2 || ' days')::interval <= now() AND access_confirmed_at IS NOT NULL
       ON CONFLICT DO NOTHING RETURNING membership_id`, [type, days]);
    for (const r of rows) {
      const { rows: [m] } = await db.query('SELECT user_id FROM memberships WHERE id = $1', [r.membership_id]);
      await notify(db, m.user_id, 'access_check', 'Do you still have access to your subscription?', { membershipId: r.membership_id, checkType: type });
    }
  }
  // Expiry prompt.
  const { rows: exp } = await db.query(
    `INSERT INTO access_checks(membership_id, check_type, due_at)
     SELECT id, 'expiry', end_date FROM memberships WHERE status IN ('expired','disputed') AND end_date <= now() AND end_date + interval '48 hours' > now()
     ON CONFLICT DO NOTHING RETURNING membership_id`);
  for (const r of exp) {
    const { rows: [m] } = await db.query('SELECT user_id FROM memberships WHERE id = $1', [r.membership_id]);
    await notify(db, m.user_id, 'access_check', 'Did your access work until the end? Report any problem within 48 hours.', { membershipId: r.membership_id, checkType: 'expiry' });
  }
  // Unanswered checks older than 48h are recorded as no_response (NOT treated as a confirmation).
  await db.query(`UPDATE access_checks SET response = 'no_response' WHERE response IS NULL AND due_at < now() - interval '48 hours'`);
  // Reminders to confirm access at 24h and 48h; mark unconfirmed at 72h.
  const { rows: rem } = await db.query(
    `UPDATE memberships SET confirm_reminders = confirm_reminders + 1 WHERE fulfilment_status = 'invited' AND access_confirmed_at IS NULL
        AND confirm_reminders < 2 AND invitation_sent_at + ((confirm_reminders + 1) * interval '24 hours') <= now() RETURNING id, user_id`);
  for (const m of rem) await notify(db, m.user_id, 'confirm_access', 'Please confirm whether your access works.', { membershipId: m.id });
  await db.query(`UPDATE memberships SET fulfilment_status = 'access_unconfirmed' WHERE fulfilment_status = 'invited' AND access_confirmed_at IS NULL AND invitation_sent_at + interval '72 hours' <= now()`);
}

async function flagOverdueInvitations() {
  const { rows } = await db.query(
    `UPDATE memberships SET fulfilment_status = 'invitation_overdue', updated_at = now()
      WHERE status = 'pending_invitation' AND fulfilment_status = 'awaiting_invitation' AND invitation_deadline < now() RETURNING id, user_id, sharer_id`);
  for (const m of rows) {
    await notify(db, m.user_id, 'invitation_overdue', 'The sharer missed the invitation deadline. You can cancel for a full refund.', { membershipId: m.id });
    await notify(db, m.sharer_id, 'invitation_overdue', 'You missed the invitation deadline. The member can claim a full refund.', { membershipId: m.id });
  }
}

module.exports = { activateFromPayment, extendFromRenewal, listForUser, markInvitationSent, confirmAccess, reportAccess, markAccessRestored, answerAccessCheck, cancelVoluntary, cancelNoDelivery, expireDue, sendAccessPulses, flagOverdueInvitations };

// Seat reservations, approval holds and join requests. Overselling is prevented by locking the
// listing row (SELECT ... FOR UPDATE) inside a transaction, never by a frontend counter.
const { withTransaction } = require('../config/database');
const { AppError } = require('../utils/errors');
const C = require('../config/constants');
const { notify } = require('./notificationService');
const trust = require('./trustService');
const { serviceAllows, isSecretMethod } = require('../utils/accessMethods');

// seats taken = live memberships + live reservations
const TAKEN_SQL = `SELECT
  (SELECT count(*) FROM memberships WHERE subscription_id = $1 AND status = ANY($2))
  + (SELECT count(*) FROM seat_reservations WHERE subscription_id = $1 AND status = ANY($3)) AS taken`;

async function lockSubscription(client, id) {
  // FOR UPDATE OF s serialises everyone trying to take a seat on this listing: the second buyer waits,
  // then sees the updated count. This is what makes "two people, one seat" safe.
  const { rows: [sub] } = await client.query(
    `SELECT s.*,sv.status AS service_status,sv.eligibility_status,
            sv.invitation_sharing_allowed,sv.credential_sharing_allowed,sv.invite_link_sharing_allowed,
            op.trust_tier,ou.account_status AS owner_status,p.max_member_seats,p.status AS plan_status,p.sharing_methods,
            (sc.subscription_id IS NOT NULL) AS credentials_ready
       FROM subscriptions s
       JOIN services sv ON sv.id = s.service_id
       LEFT JOIN owner_profiles op ON op.user_id = s.owner_id
       LEFT JOIN users ou ON ou.id = s.owner_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
       LEFT JOIN subscription_credentials sc ON sc.subscription_id=s.id
      WHERE s.id = $1 FOR UPDATE OF s`, [id]);
  if (!sub) throw new AppError(404, 'Listing not found');
  return sub;
}

async function reserveSeat(client, { subscriptionId, userId, type = 'checkout', ttlMs = C.CHECKOUT_HOLD_MS }) {
  const sub = await lockSubscription(client, subscriptionId);
  if (sub.status !== 'active') throw new AppError(409, 'Listing is not available', 'LISTING_INACTIVE');
  if (sub.approval_status !== 'approved') throw new AppError(409, 'Listing is not approved', 'LISTING_NOT_APPROVED');
  if (sub.service_status !== 'active') throw new AppError(409, 'This service is not currently available', 'SERVICE_INACTIVE');
  if (sub.eligibility_status !== 'approved') throw new AppError(409, 'This service is not currently available', 'SERVICE_NOT_APPROVED');
  if (sub.plan_id && sub.plan_status !== 'active') throw new AppError(409, 'This plan is not currently available');
  if (sub.plan_id && (sub.total_seats > sub.max_member_seats || !sub.sharing_methods.includes(sub.sharing_method))) {
    throw new AppError(409, 'This listing no longer meets its plan restrictions');
  }
  if (!serviceAllows(sub, sub.sharing_method)) throw new AppError(409, 'This access method is not approved for this service');
  if (isSecretMethod(sub.sharing_method) && !sub.credentials_ready) {
    throw new AppError(409, 'Access details are not ready for this listing yet');
  }
  if (sub.ownership_type === 'member') {
    if (!sub.trust_tier) throw new AppError(403, 'The listing owner is not eligible to sell');
    trust.assertCanSell(sub.trust_tier);
    trust.assertOwnerActive(sub);
    if (sub.owner_id === userId) throw new AppError(403, 'You cannot join your own listing', 'SELF_DEALING');
  }

  const { rows: [live] } = await client.query(
    `SELECT 1 FROM memberships WHERE subscription_id = $1 AND user_id = $2 AND status = ANY($3)`, [subscriptionId, userId, C.LIVE_MEMBERSHIP]);
  if (live) throw new AppError(409, 'You already have a membership on this listing');

  const { rows: [t] } = await client.query(TAKEN_SQL, [subscriptionId, C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION]);
  if (t.taken >= sub.total_seats) throw new AppError(409, 'No seats available', 'SOLD_OUT');

  const expires = new Date(Date.now() + ttlMs);
  const hardExpires = type === 'approval_hold' ? expires : new Date(Date.now() + C.UNCERTAIN_HOLD_MAX_MS);
  await client.query('SAVEPOINT reserve_seat'); // so a unique violation doesn't poison the outer transaction
  try {
    const { rows: [r] } = await client.query(
      `INSERT INTO seat_reservations(subscription_id, user_id, type, expires_at, hard_expires_at) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [subscriptionId, userId, type, expires, hardExpires]);
    return r;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT reserve_seat');
    if (e.code === '23505') throw new AppError(409, 'You already hold a seat on this listing');
    throw e;
  }
}

// Each unpaid provider checkout holds a seat, so a member may have only a few open at a time (audit L-5).
// The user row is locked: simultaneous requests are counted one after another.
async function assertCanStartCheckout(client, userId) {
  await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
  const { rows: [open] } = await client.query(
    `SELECT count(*)::int AS n FROM payments p JOIN seat_reservations r ON r.id = p.reservation_id
      WHERE p.user_id = $1 AND p.purpose = 'new' AND p.status IN ('initialized','pending') AND r.status = ANY($2)`, [userId, C.LIVE_RESERVATION]);
  if (open.n >= C.MAX_OPEN_CHECKOUTS) {
    throw new AppError(429, `You already have ${open.n} payments waiting. Finish or cancel one before starting another.`, 'TOO_MANY_CHECKOUTS');
  }
}

async function setReservationStatus(id, status, db = require('../config/database')) {
  await db.query(`UPDATE seat_reservations SET status = $2 WHERE id = $1 AND status IN ('active','pending_payment_hold')`, [id, status]);
}

// ---- Manual-approval flow: approve first, pay after ----
async function createJoinRequest(userId, subscriptionId) {
  return withTransaction(async (c) => {
    const { rows: [sub] } = await c.query('SELECT approval_mode, owner_id, ownership_type, title FROM subscriptions WHERE id = $1', [subscriptionId]);
    if (!sub || sub.approval_mode !== 'manual' || sub.ownership_type !== 'member' || !sub.owner_id) {
      throw new AppError(400, 'This listing does not use sharer approval');
    }
    const { rows: [n] } = await c.query(`SELECT count(*) AS n FROM join_requests WHERE user_id = $1 AND status IN ('pending','approved')`, [userId]);
    if (n.n >= C.MAX_PENDING_REQUESTS) throw new AppError(429, 'Too many pending requests', 'TOO_MANY_REQUESTS'); // anti seat-blocking
    const reservation = await reserveSeat(c, { subscriptionId, userId, type: 'approval_hold', ttlMs: C.APPROVAL_HOLD_MS });
    const { rows: [jr] } = await c.query(
      `INSERT INTO join_requests(subscription_id, user_id, reservation_id, sharer_deadline) VALUES ($1,$2,$3,$4) RETURNING *`,
      [subscriptionId, userId, reservation.id, reservation.expires_at]);
    await notify(c, sub.owner_id, 'join_request', `New request for "${sub.title}". Respond within 12 hours.`, { joinRequestId: jr.id });
    return jr;
  });
}

async function loadRequestForSharer(c, sharerId, requestId) {
  const { rows: [jr] } = await c.query(
    `SELECT jr.*, s.owner_id, s.title FROM join_requests jr JOIN subscriptions s ON s.id = jr.subscription_id WHERE jr.id = $1 FOR UPDATE OF jr`, [requestId]);
  if (!jr || jr.owner_id !== sharerId) throw new AppError(404, 'Request not found');
  if (jr.status !== 'pending' || new Date(jr.sharer_deadline) < new Date()) throw new AppError(409, 'Request is no longer pending');
  return jr;
}

async function approveJoinRequest(sharerId, requestId) {
  return withTransaction(async (c) => {
    const jr = await loadRequestForSharer(c, sharerId, requestId);
    const payBy = new Date(Date.now() + C.PAYMENT_HOLD_MS);
    // Extend the SAME reservation (seat stays held) but only 30 minutes to pay.
    const upd = await c.query(
      `UPDATE seat_reservations SET type = 'payment_hold', expires_at = $2, hard_expires_at = $3 WHERE id = $1 AND status = 'active'`,
      [jr.reservation_id, payBy, new Date(Date.now() + C.UNCERTAIN_HOLD_MAX_MS)]);
    if (!upd.rowCount) throw new AppError(409, 'The held seat has already expired');
    await c.query(`UPDATE join_requests SET status = 'approved', approved_at = now(), payment_deadline = $2 WHERE id = $1`, [requestId, payBy]);
    await notify(c, jr.user_id, 'request_approved', `Approved! Pay within 30 minutes to secure "${jr.title}".`, { joinRequestId: requestId });
    return { id: requestId, status: 'approved', paymentDeadline: payBy };
  });
}

async function rejectJoinRequest(sharerId, requestId) {
  return withTransaction(async (c) => {
    const jr = await loadRequestForSharer(c, sharerId, requestId);
    await c.query(`UPDATE join_requests SET status = 'rejected' WHERE id = $1`, [requestId]);
    await c.query(`UPDATE seat_reservations SET status = 'cancelled' WHERE id = $1`, [jr.reservation_id]); // seat released; nothing was charged
    await notify(c, jr.user_id, 'request_rejected', `Your request for "${jr.title}" was declined.`, {});
    return { id: requestId, status: 'rejected' };
  });
}

// Marks requests expired once their seat hold lapsed (sharer silent, or joiner didn't pay in time).
async function syncJoinRequests() {
  const db = require('../config/database');
  await db.query(
    `UPDATE join_requests SET status = 'expired'
      WHERE status IN ('pending','approved')
        AND reservation_id IN (SELECT id FROM seat_reservations WHERE status IN ('expired','cancelled'))`);
}

module.exports = { reserveSeat, assertCanStartCheckout, setReservationStatus, createJoinRequest, approveJoinRequest, rejectJoinRequest, syncJoinRequests };

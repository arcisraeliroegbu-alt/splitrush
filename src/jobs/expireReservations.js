// Every minute: expire lapsed seat holds, but RECONCILE uncertain payments first (spec section 6).
const db = require('../config/database');
const seats = require('../services/seatService');
const payments = require('../services/paymentService');

exports.run = async () => {
  const { rows } = await db.query(
    `SELECT r.id, r.status, r.hard_expires_at, p.id AS payment_id, p.flutterwave_reference
       FROM seat_reservations r
       LEFT JOIN payments p ON p.reservation_id = r.id AND p.status IN ('initialized','pending')
      WHERE r.status IN ('active','pending_payment_hold') AND r.expires_at < now() LIMIT 200`);
  for (const r of rows) {
    if (!r.payment_id) { await seats.setReservationStatus(r.id, 'expired'); continue; }   // nothing is being paid: release the seat
    const outcome = await payments.reconcileByReference(r.flutterwave_reference);          // ask Flutterwave before deciding
    if (outcome === 'successful') continue;                                                // already converted to a membership
    if (outcome === 'failed' || outcome === 'not_found') {
      await seats.setReservationStatus(r.id, 'expired');
      if (outcome === 'not_found') await db.query(`UPDATE payments SET status = 'abandoned' WHERE id = $1 AND status IN ('initialized','pending')`, [r.payment_id]);
      continue;
    }
    // pending / unknown / flagged: keep the seat, but only until the 60-minute hard cap.
    if (new Date(r.hard_expires_at) < new Date()) {
      await seats.setReservationStatus(r.id, 'expired');
      await db.query('UPDATE payments SET needs_manual_review = true WHERE id = $1', [r.payment_id]);   // lands in the manual queue
    } else if (r.status === 'active') {
      await db.query(`UPDATE seat_reservations SET status = 'pending_payment_hold' WHERE id = $1`, [r.id]);
    }
  }
  await seats.syncJoinRequests();
};

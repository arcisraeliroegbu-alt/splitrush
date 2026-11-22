// Catches missed webhooks: re-checks unsettled payments and anything in the manual-review queue.
const db = require('../config/database');
const payments = require('../services/paymentService');

exports.run = async () => {
  const { rows } = await db.query(
    `SELECT flutterwave_reference FROM payments
      WHERE (status IN ('initialized','pending') AND created_at < now() - interval '2 minutes' AND created_at > now() - interval '7 days')
         OR (needs_manual_review AND status NOT IN ('flagged','successful','refunded','partially_refunded'))
      ORDER BY created_at LIMIT 100`);
  for (const p of rows) await payments.reconcileByReference(p.flutterwave_reference);
};

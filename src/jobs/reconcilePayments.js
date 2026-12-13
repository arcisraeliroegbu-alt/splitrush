// Catches missed webhooks: re-checks unsettled payments and anything in the manual-review queue.
const db = require('../config/database');
const payments = require('../services/paymentService');

// Still-payable payments first, newest first. Each payment is re-checked at most every 10 minutes
// while its transfer account is open and every 45 minutes after, so old dead payments can never
// crowd out new ones (the batch is capped) or flood Flutterwave with verification calls.
exports.run = async () => {
  const { rows } = await db.query(
    `SELECT id, flutterwave_reference FROM payments
      WHERE ((status IN ('initialized','pending') AND created_at < now() - interval '2 minutes' AND created_at > now() - interval '7 days')
         OR (needs_manual_review AND status NOT IN ('flagged','successful','refunded','partially_refunded'))
         -- cancelled or expired bank transfers can still receive a late transfer
         OR (payment_method = 'bank_transfer' AND status IN ('abandoned','failed')
             AND virtual_account_number IS NOT NULL AND created_at > now() - interval '2 days'))
        AND (last_reconciled_at IS NULL OR last_reconciled_at < now() - CASE
              WHEN COALESCE(virtual_account_expiry, created_at + interval '1 hour') > now() THEN interval '10 minutes'
              ELSE interval '45 minutes' END)
      ORDER BY (status IN ('initialized','pending')) DESC, created_at DESC LIMIT 100`);
  for (const p of rows) {
    try {
      await payments.reconcileByReference(p.flutterwave_reference);
    } catch (error) {
      console.error('[payments] reconciliation failed', p.flutterwave_reference, error.message);
      require('../monitoring').reportBackground(error, 'reconcilePayments', 'reconcile_payment');
    }
    await db.query('UPDATE payments SET last_reconciled_at = now() WHERE id = $1', [p.id]).catch(() => {});
  }
};

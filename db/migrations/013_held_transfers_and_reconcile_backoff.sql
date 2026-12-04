BEGIN;

-- 1. Transfers held for review can now be resolved by an admin (credit to the payer's wallet, or
--    record that the money was returned outside SplitRush). Who/when/why is kept on the row.
--    received_amount: what Flutterwave verified when a seat payment was flagged.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS received_amount bigint;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolution text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES users(id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolution_note text;
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_received_amount_check;
ALTER TABLE payments ADD CONSTRAINT payments_received_amount_check CHECK (received_amount IS NULL OR received_amount >= 0);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_resolution_check;
ALTER TABLE payments ADD CONSTRAINT payments_resolution_check CHECK (resolution IS NULL OR resolution IN ('credited_to_wallet','returned_externally'));

ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolution text;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES users(id);
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolution_note text;
ALTER TABLE wallet_funding_attempts DROP CONSTRAINT IF EXISTS wallet_funding_attempts_resolution_check;
ALTER TABLE wallet_funding_attempts ADD CONSTRAINT wallet_funding_attempts_resolution_check CHECK (resolution IS NULL OR resolution IN ('credited_to_wallet','returned_externally'));
ALTER TABLE wallet_funding_attempts DROP CONSTRAINT IF EXISTS wallet_funding_attempts_status_check;
ALTER TABLE wallet_funding_attempts ADD CONSTRAINT wallet_funding_attempts_status_check CHECK (status IN
  ('creating','pending','successful','failed','expired','cancelled','manual_review','returned'));

-- 4. What Flutterwave reports for a credited deposit (paid amount and its fee), for reconciling
--    against settlements. Kept as data only: who bears the fee is not assumed in the ledger.
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS provider_paid_amount bigint;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS provider_fee bigint;

-- 2. Reconciliation back-off: when each record was last re-checked with Flutterwave, so the jobs
--    check the newest/still-payable records first and stop hammering dead ones.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS last_reconciled_at timestamptz;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS last_reconciled_at timestamptz;
CREATE INDEX IF NOT EXISTS payments_reconcile_idx ON payments(status, created_at);
CREATE INDEX IF NOT EXISTS payments_flagged_idx ON payments(created_at) WHERE status = 'flagged';

COMMIT;

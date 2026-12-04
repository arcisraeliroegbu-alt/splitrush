BEGIN;

-- Deposits into a customer's Flutterwave Payout Subaccount (dedicated account).
-- Flutterwave notifies these as `transfer.completed` with a `PSA_...` reference. The money lands in
-- the customer's subaccount, NOT the merchant balance, so it is only spendable after a verified
-- "sweep" transfer (debit_subaccount -> merchant ID) has completed.
CREATE TABLE IF NOT EXISTS payout_subaccount_fundings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id),                    -- NULL until the deposit is matched to a subaccount
  wallet_id uuid REFERENCES wallets(id),
  account_reference text REFERENCES flutterwave_payout_subaccounts(account_reference),
  provider_transfer_id text NOT NULL UNIQUE,            -- data.id of the funding notification
  provider_reference text NOT NULL UNIQUE,              -- data.reference ("PSA_..."), also used for PSA refunds
  amount bigint NOT NULL CHECK (amount >= 0),           -- kobo, from the server-side verification
  currency text NOT NULL DEFAULT 'NGN',
  status text NOT NULL DEFAULT 'received' CHECK (status IN (
    'received',              -- webhook stored, not yet verified with Flutterwave
    'awaiting_settlement',   -- verified; sweeping to the merchant balance is disabled or not started
    'sweeping',              -- sweep transfer requested; waiting for Flutterwave to complete it
    'credited',              -- sweep verified, customer wallet credited
    'manual_review',         -- unmatched, mismatched, over a limit, or sweep failed
    'refunded'
  )),
  sweep_reference text UNIQUE,
  sweep_transfer_id text,
  failure_reason text,
  verified_at timestamptz,
  credited_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payout_subaccount_fundings_status_idx
  ON payout_subaccount_fundings(status, updated_at);
CREATE INDEX IF NOT EXISTS payout_subaccount_fundings_user_idx
  ON payout_subaccount_fundings(user_id, created_at DESC);

ALTER TABLE flutterwave_payout_subaccounts
  ADD COLUMN IF NOT EXISTS last_error text;

-- Webhook audit: keep the failure reason and how many times delivery was attempted.
ALTER TABLE webhook_events
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_error text;

-- Funding-attempt reconciliation looks attempts up by status and age.
CREATE INDEX IF NOT EXISTS wallet_funding_attempts_reconcile_idx
  ON wallet_funding_attempts(status, created_at);

COMMIT;

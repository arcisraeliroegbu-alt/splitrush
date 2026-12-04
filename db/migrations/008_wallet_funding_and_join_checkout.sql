BEGIN;

ALTER TABLE wallets
  ADD COLUMN IF NOT EXISTS funding_hold_balance bigint NOT NULL DEFAULT 0
    CHECK (funding_hold_balance >= 0);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS seat_price bigint CHECK (seat_price IS NULL OR seat_price >= 0),
  ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS virtual_account_amount bigint CHECK (virtual_account_amount IS NULL OR virtual_account_amount >= 0);

CREATE TABLE IF NOT EXISTS wallet_funding_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id uuid NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  tx_ref text NOT NULL UNIQUE,
  amount bigint NOT NULL CHECK (amount BETWEEN 100000 AND 2000000),
  status text NOT NULL DEFAULT 'creating' CHECK (status IN
    ('creating','pending','successful','failed','expired','cancelled','manual_review')),
  account_number text,
  bank_name text,
  account_name text,
  provider_amount bigint CHECK (provider_amount IS NULL OR provider_amount >= 0),
  provider_reference text UNIQUE,
  provider_transaction_id text UNIQUE,
  expires_at timestamptz NOT NULL,
  cancelled_at timestamptz,
  paid_at timestamptz,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_funding_attempts_capacity_idx
  ON wallet_funding_attempts(user_id, expires_at)
  WHERE status IN ('creating','pending');
CREATE INDEX IF NOT EXISTS wallet_funding_attempts_status_idx
  ON wallet_funding_attempts(status, expires_at);

CREATE TABLE IF NOT EXISTS flutterwave_payout_subaccounts (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider_id text NOT NULL UNIQUE,
  account_reference text NOT NULL UNIQUE,
  barter_id text NOT NULL,
  account_name text NOT NULL,
  account_number text,
  bank_name text,
  bank_code text,
  currency text NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  status text NOT NULL DEFAULT 'creating' CHECK (status IN ('creating','active','failed','disabled')),
  provisioned_at timestamptz,
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;

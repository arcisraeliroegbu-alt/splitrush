BEGIN;

CREATE OR REPLACE FUNCTION forbid_changes() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END;
$$ LANGUAGE plpgsql;

ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'flutterwave_checkout'
  CHECK (payment_method IN ('flutterwave_checkout','wallet','bank_transfer'));
ALTER TABLE payments ADD COLUMN IF NOT EXISTS virtual_account_number text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS virtual_account_bank text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS virtual_account_expiry timestamptz;

CREATE TABLE IF NOT EXISTS wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  currency text NOT NULL DEFAULT 'NGN',
  available_balance bigint NOT NULL DEFAULT 0 CHECK (available_balance >= 0),
  pending_balance bigint NOT NULL DEFAULT 0 CHECK (pending_balance >= 0),
  reserved_balance bigint NOT NULL DEFAULT 0 CHECK (reserved_balance >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','frozen')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id bigserial PRIMARY KEY,
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  user_id uuid NOT NULL REFERENCES users(id),
  type text NOT NULL CHECK (type IN ('funding','seat_payment','earning_pending','earning_available','platform_fee','withdrawal','withdrawal_reversal','refund','adjustment')),
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'NGN',
  status text NOT NULL DEFAULT 'successful' CHECK (status IN ('pending','successful','failed','reversed','refunded')),
  reference text NOT NULL,
  reference_type text,
  reference_id uuid,
  flutterwave_reference text,
  description text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_tx_reference_unique ON wallet_transactions(reference);
DROP TRIGGER IF EXISTS wallet_tx_append_only ON wallet_transactions;
CREATE TRIGGER wallet_tx_append_only BEFORE UPDATE OR DELETE ON wallet_transactions FOR EACH ROW EXECUTE FUNCTION forbid_changes();

CREATE TABLE IF NOT EXISTS flutterwave_virtual_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id),
  wallet_id uuid REFERENCES wallets(id),
  account_type text NOT NULL CHECK (account_type IN ('static','dynamic')),
  provider_account_id text,
  account_number text NOT NULL,
  bank_name text NOT NULL,
  bank_code text,
  account_name text,
  tx_ref text NOT NULL,
  flw_ref text,
  currency text NOT NULL DEFAULT 'NGN',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','expired','failed')),
  expires_at timestamptz,
  provider_payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(account_number, bank_name),
  UNIQUE(tx_ref)
);
CREATE INDEX IF NOT EXISTS flutterwave_virtual_accounts_user_idx ON flutterwave_virtual_accounts(user_id, account_type);

CREATE TABLE IF NOT EXISTS withdrawal_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  bank_name text NOT NULL,
  bank_code text NOT NULL,
  account_number text NOT NULL,
  account_name text NOT NULL,
  provider_beneficiary_reference text,
  verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, account_number, bank_code)
);

CREATE TABLE IF NOT EXISTS wallet_withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  withdrawal_account_id uuid NOT NULL REFERENCES withdrawal_accounts(id),
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'NGN',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','successful','failed','reversed','cancelled')),
  reference text NOT NULL UNIQUE,
  idempotency_key text NOT NULL,
  flutterwave_transfer_id text,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE(user_id, idempotency_key)
);

INSERT INTO wallets(user_id, currency)
SELECT id, 'NGN' FROM users
ON CONFLICT (user_id) DO NOTHING;

COMMIT;

BEGIN;

-- Settings page (design/SETTINGS.md), stage 4.

-- 1. Settings fields on users.
--    email_reminders_enabled: the one optional-email switch (S8).
--    credentials_changed_at: last password or email change; a first payout account added within 24h
--    of it gets the payout hold (S2).
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_reminders_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS credentials_changed_at timestamptz;

-- 2. Pending email changes: only a hash of the emailed token is stored; 24h expiry; single use.
CREATE TABLE IF NOT EXISTS email_change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  new_email text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS email_change_requests_one_open
  ON email_change_requests(user_id) WHERE used_at IS NULL AND cancelled_at IS NULL;

-- 3. Payout accounts (the existing withdrawal_accounts table, upgraded).
--    The account number becomes encrypted (AES-256-GCM, SUBSCRIPTION_CREDENTIALS_KEY); the plain column
--    is emptied by scripts/secure-payout-accounts.js. Each save is a new row; the old one is
--    deactivated (kept for history and for withdrawals already approved to it).
ALTER TABLE withdrawal_accounts ALTER COLUMN account_number DROP NOT NULL;
ALTER TABLE withdrawal_accounts DROP CONSTRAINT IF EXISTS withdrawal_accounts_user_id_account_number_bank_code_key;
ALTER TABLE withdrawal_accounts
  ADD COLUMN IF NOT EXISTS account_last4 char(4),
  ADD COLUMN IF NOT EXISTS account_number_enc bytea,
  ADD COLUMN IF NOT EXISTS account_number_nonce bytea,
  ADD COLUMN IF NOT EXISTS account_number_tag bytea,
  ADD COLUMN IF NOT EXISTS account_number_key_version integer,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending_review',
  ADD COLUMN IF NOT EXISTS name_matched boolean,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS withdrawals_enabled_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS review_note text,
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz;
ALTER TABLE withdrawal_accounts DROP CONSTRAINT IF EXISTS withdrawal_accounts_status_check;
ALTER TABLE withdrawal_accounts ADD CONSTRAINT withdrawal_accounts_status_check
  CHECK (status IN ('verified','pending_review','rejected'));
ALTER TABLE withdrawal_accounts DROP CONSTRAINT IF EXISTS withdrawal_accounts_number_stored;
ALTER TABLE withdrawal_accounts ADD CONSTRAINT withdrawal_accounts_number_stored
  CHECK (account_number IS NOT NULL OR account_number_enc IS NOT NULL);
ALTER TABLE withdrawal_accounts DROP CONSTRAINT IF EXISTS withdrawal_accounts_active_ready;
ALTER TABLE withdrawal_accounts ADD CONSTRAINT withdrawal_accounts_active_ready
  CHECK (NOT is_active OR (account_last4 IS NOT NULL AND withdrawals_enabled_at IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_accounts_one_active ON withdrawal_accounts(user_id) WHERE is_active;
CREATE INDEX IF NOT EXISTS withdrawal_accounts_review_idx ON withdrawal_accounts(created_at) WHERE is_active AND status = 'pending_review';

-- Existing rows: last 4 digits, and keep each account's current 72h clock (S2).
UPDATE withdrawal_accounts SET account_last4 = right(account_number, 4)
 WHERE account_last4 IS NULL AND account_number IS NOT NULL;
UPDATE withdrawal_accounts SET withdrawals_enabled_at = GREATEST(created_at, updated_at) + interval '72 hours'
 WHERE withdrawals_enabled_at IS NULL;

COMMIT;

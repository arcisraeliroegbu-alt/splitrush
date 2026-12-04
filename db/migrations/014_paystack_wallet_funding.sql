BEGIN;

-- Paystack stage 1-2: a dedicated (reusable) bank account per customer for wallet top-ups.

-- 1. Consent. The Paystack account is covered by the Terms, so the Terms version a user accepted
--    (and when) is recorded. An account is only requested for users on the current version.
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;

-- 2. One Paystack dedicated account per user.
--    queued -> requesting (claimed by a worker) -> requested (Paystack is creating it; the result
--    arrives by webhook) -> active. 'failed' is retried with back-off until max attempts.
CREATE TABLE IF NOT EXISTS paystack_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','requesting','requested','active','failed')),
  customer_email text NOT NULL,             -- the email sent to Paystack; matches the customer in its webhooks
  customer_code text UNIQUE,
  account_number text UNIQUE,
  account_name text,
  bank_name text,
  bank_slug text,                           -- provider slug, needed to requery the account
  preferred_bank text NOT NULL,
  terms_version text NOT NULL,              -- Terms version the user had accepted when it was requested
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  last_checked_at timestamptz,              -- last time Paystack was asked whether the account exists
  last_intent_at timestamptz,               -- last time the user opened the account details to send money
  last_requeried_at timestamptz,            -- Paystack allows one requery per account every 10 minutes
  requested_at timestamptz,
  activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR (account_number IS NOT NULL AND bank_name IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS paystack_accounts_work_idx ON paystack_accounts(status, next_attempt_at);

-- 3. Every verified deposit into a dedicated account, recorded once (unique Paystack transaction id).
--    credited: added to the wallet. manual_review: held (over the wallet cap, frozen wallet, customer
--    mismatch) or not matched to any account (user_id NULL). returned: an admin recorded that the
--    money went back to the sender outside SplitRush.
CREATE TABLE IF NOT EXISTS paystack_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_transaction_id text NOT NULL UNIQUE,
  reference text NOT NULL UNIQUE,
  user_id uuid REFERENCES users(id),
  wallet_id uuid REFERENCES wallets(id),
  paystack_account_id uuid REFERENCES paystack_accounts(id),
  amount bigint NOT NULL CHECK (amount > 0),          -- kobo, from Paystack's verification
  fees bigint CHECK (fees IS NULL OR fees >= 0),      -- Paystack's fee if reported (SplitRush absorbs it)
  currency text NOT NULL DEFAULT 'NGN',
  receiver_account_number text,
  sender_name text,
  status text NOT NULL CHECK (status IN ('credited','manual_review','returned')),
  failure_reason text,
  paid_at timestamptz,
  resolution text CHECK (resolution IS NULL OR resolution IN ('credited_to_wallet','returned_externally')),
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS paystack_deposits_review_idx ON paystack_deposits(created_at) WHERE status = 'manual_review';

-- 4. Provider-neutral reference on wallet history rows (flutterwave_reference stays for old rows).
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS provider_reference text;

COMMIT;

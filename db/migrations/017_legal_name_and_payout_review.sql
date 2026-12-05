BEGIN;

-- design/WITHDRAWALS.md Parts 4B, 4C and 4D.

-- 1. Legal name (payout-account name matching only; never shown publicly) and the security cooldown.
ALTER TABLE users ADD COLUMN IF NOT EXISTS legal_name varchar(100);
ALTER TABLE users ADD COLUMN IF NOT EXISTS legal_name_updated_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS withdrawals_blocked_until timestamptz;

-- Existing users: the first + last name from signup (or the Google profile at signup), only when both
-- exist and contain plain name characters. Anyone else is asked before their first payout account.
UPDATE users
   SET legal_name = left(regexp_replace(btrim(first_name || ' ' || last_name), '\s+', ' ', 'g'), 100)
 WHERE legal_name IS NULL
   AND btrim(coalesce(first_name, '')) <> '' AND btrim(coalesce(last_name, '')) <> ''
   AND (first_name || ' ' || last_name) ~ '^[[:alpha:] .''’-]+$';

-- 2. Payout-account review: fingerprint (HMAC-SHA256 of bank code + account number, keyed with
--    PAYOUT_FINGERPRINT_KEY; never the raw number), automatic flags, rejection reason, and the account
--    a pending change would replace (the old account stays active until the change is approved).
ALTER TABLE withdrawal_accounts
  ADD COLUMN IF NOT EXISTS account_fingerprint char(64),
  ADD COLUMN IF NOT EXISTS review_flags text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS review_reason varchar(100),
  ADD COLUMN IF NOT EXISTS replaces_account_id uuid REFERENCES withdrawal_accounts(id);
CREATE INDEX IF NOT EXISTS withdrawal_accounts_fingerprint_idx ON withdrawal_accounts(account_fingerprint);
-- In review = the active account, or a change waiting to replace it (replaces_account_id). Older
-- inactive rows saved before scripts/secure-payout-accounts.js ran are history, not reviews.
DROP INDEX IF EXISTS withdrawal_accounts_review_idx;
CREATE INDEX IF NOT EXISTS withdrawal_accounts_review_idx ON withdrawal_accounts(created_at)
  WHERE status = 'pending_review' AND (is_active OR replaces_account_id IS NOT NULL);
-- At most one change waiting for review per user.
CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_accounts_one_pending_change
  ON withdrawal_accounts(user_id) WHERE status = 'pending_review' AND NOT is_active AND replaces_account_id IS NOT NULL;

-- 3. "Confirm it's you" (Part 4C): emailed codes and short-lived grants. Only hashes are stored.
CREATE TABLE IF NOT EXISTS reauth_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  purpose text NOT NULL CHECK (purpose IN ('payout_account','legal_name','pin_set','pin_reset')),
  code_hash text NOT NULL,
  attempts smallint NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reauth_codes_user_idx ON reauth_codes(user_id, purpose, created_at DESC);
CREATE TABLE IF NOT EXISTS reauth_grants (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  purpose text NOT NULL CHECK (purpose IN ('payout_account','legal_name','pin_set','pin_reset')),
  token_version integer NOT NULL,             -- a sign-out-everywhere or password change ends the grant
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  pin_set_used_at timestamptz,                -- a payout_account grant may also cover one pin_set
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;

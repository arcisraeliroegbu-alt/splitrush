BEGIN;

-- design/WITHDRAWALS.md (v1.3): withdrawals through Paystack Transfers. Extends the existing
-- withdrawal_accounts, wallet_withdrawals and financial_ledger instead of adding parallel tables.

-- 0. Safety: unfinished Flutterwave withdrawals must be settled first (the Flutterwave payout path is
--    retired by this release).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM wallet_withdrawals
             WHERE status IN ('pending_review','approved','processing','uncertain','pending')
               AND to_jsonb(wallet_withdrawals) ->> 'provider' IS DISTINCT FROM 'paystack') THEN
    RAISE EXCEPTION 'Settle unfinished Flutterwave withdrawals before running migration 018';
  END IF;
END $$;

-- 1. Payout accounts move to Paystack: bank codes from GET /bank, a transfer recipient from
--    POST /transferrecipient. Rows saved earlier keep bank_provider = 'flutterwave' until
--    scripts/paystack-payout-recipients.js moves them (or the user adds the account again). New code
--    always sets bank_provider / provider explicitly; the defaults describe the older rows.
ALTER TABLE withdrawal_accounts
  ADD COLUMN IF NOT EXISTS bank_provider text NOT NULL DEFAULT 'flutterwave',
  ADD COLUMN IF NOT EXISTS recipient_code text;
ALTER TABLE withdrawal_accounts DROP CONSTRAINT IF EXISTS withdrawal_accounts_bank_provider_check;
ALTER TABLE withdrawal_accounts ADD CONSTRAINT withdrawal_accounts_bank_provider_check
  CHECK (bank_provider IN ('flutterwave','paystack'));
ALTER TABLE withdrawal_accounts DROP CONSTRAINT IF EXISTS withdrawal_accounts_paystack_recipient;
ALTER TABLE withdrawal_accounts ADD CONSTRAINT withdrawal_accounts_paystack_recipient
  CHECK (bank_provider <> 'paystack' OR recipient_code IS NOT NULL);

-- 2. Withdrawal PIN (Part 4A): bcrypt hash only, never the PIN.
CREATE TABLE IF NOT EXISTS withdrawal_pins (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  pin_hash text NOT NULL,
  failed_attempts smallint NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_at timestamptz,
  set_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Withdrawals. amount = what leaves the user's balance (kobo); net_amount = what Paystack sends;
--    fee = Paystack transfer fee + stamp duty (W2: the Sharer pays). One reference for life.
ALTER TABLE wallet_withdrawals
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'flutterwave',
  ADD COLUMN IF NOT EXISTS fee bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS net_amount bigint,
  ADD COLUMN IF NOT EXISTS recipient_code text,
  ADD COLUMN IF NOT EXISTS transfer_code text,
  ADD COLUMN IF NOT EXISTS paystack_status text,
  ADD COLUMN IF NOT EXISTS requires_review boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS review_decision text,
  ADD COLUMN IF NOT EXISTS initiation_uncertain boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS attempt_count smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_result text,
  ADD COLUMN IF NOT EXISTS last_alert_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE wallet_withdrawals DROP CONSTRAINT IF EXISTS wallet_withdrawals_paystack_shape;
ALTER TABLE wallet_withdrawals ADD CONSTRAINT wallet_withdrawals_paystack_shape CHECK (
  provider <> 'paystack' OR (
    status IN ('pending','processing','successful','failed','reversed','rejected')
    AND fee >= 0 AND net_amount > 0 AND net_amount + fee = amount
    AND recipient_code IS NOT NULL
    AND reference ~ '^[a-z0-9_-]{16,50}$'
    AND (review_decision IS NULL OR review_decision IN ('approved','rejected'))
    AND (approval_result IS NULL OR approval_result IN ('approved','rejected'))));
-- W6: one in-flight withdrawal per user.
CREATE UNIQUE INDEX IF NOT EXISTS wallet_withdrawals_one_inflight
  ON wallet_withdrawals(user_id) WHERE provider = 'paystack' AND status IN ('pending','processing');
CREATE INDEX IF NOT EXISTS wallet_withdrawals_reconcile_idx
  ON wallet_withdrawals(updated_at) WHERE provider = 'paystack' AND status IN ('pending','processing');

-- 4. Status history (append-only).
CREATE TABLE IF NOT EXISTS withdrawal_status_history (
  id bigserial PRIMARY KEY,
  withdrawal_id uuid NOT NULL REFERENCES wallet_withdrawals(id),
  from_status text,
  to_status text NOT NULL,
  source text NOT NULL CHECK (source IN ('api','webhook','reconcile','approval','admin')),
  paystack_status text,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS withdrawal_status_history_idx ON withdrawal_status_history(withdrawal_id, created_at);
DROP TRIGGER IF EXISTS withdrawal_history_append_only ON withdrawal_status_history;
CREATE TRIGGER withdrawal_history_append_only BEFORE UPDATE OR DELETE ON withdrawal_status_history
  FOR EACH ROW EXECUTE FUNCTION forbid_changes();

-- 5. Each money movement of a withdrawal happens at most once (release-once rule, §7.6).
CREATE UNIQUE INDEX IF NOT EXISTS financial_ledger_withdrawal_once
  ON financial_ledger(transaction_type, reference_id)
  WHERE reference_type = 'wallet_withdrawal'
    AND transaction_type IN ('withdrawal_reserve','withdrawal_sent','withdrawal_fee','withdrawal_fee_reversal','withdrawal_release');

COMMIT;

-- 019: Manual withdrawals (design/WITHDRAWALS.md v2.0). Members request a withdrawal; the owner pays it
-- from the business bank, then approves it in admin with the bank's transfer reference. Paystack is
-- used only for the bank list and account-name lookup (no transfers, recipients or approval URL).
-- Older Flutterwave/Paystack rows stay as history. Idempotent; safe to run more than once.
BEGIN;

-- 0. Safety: no automated withdrawal may still be in flight.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM wallet_withdrawals WHERE provider = 'paystack' AND status IN ('pending','processing')) THEN
    RAISE EXCEPTION 'Settle in-flight Paystack withdrawals before running migration 019';
  END IF;
END $$;

-- 1. Withdrawals: manual rows are requested -> completed | rejected, completed -> failed. Bank details
--    are a snapshot taken at request time. Manual payouts have no fee (M4 = A: SplitRush absorbs it).
ALTER TABLE wallet_withdrawals DROP CONSTRAINT IF EXISTS wallet_withdrawals_status_check;
ALTER TABLE wallet_withdrawals ADD CONSTRAINT wallet_withdrawals_status_check CHECK (status IN
  ('pending_review','approved','processing','uncertain','successful','failed','reversed','rejected','cancelled','pending',
   'requested','completed'));
ALTER TABLE wallet_withdrawals
  ADD COLUMN IF NOT EXISTS bank_name text,
  ADD COLUMN IF NOT EXISTS bank_code text,
  ADD COLUMN IF NOT EXISTS account_name text,
  ADD COLUMN IF NOT EXISTS account_last4 text,
  ADD COLUMN IF NOT EXISTS bank_reference text,
  ADD COLUMN IF NOT EXISTS reject_reason text,
  ADD COLUMN IF NOT EXISTS failure_reference text,
  ADD COLUMN IF NOT EXISTS failed_at timestamptz;
ALTER TABLE wallet_withdrawals DROP CONSTRAINT IF EXISTS wallet_withdrawals_provider_check;
ALTER TABLE wallet_withdrawals ADD CONSTRAINT wallet_withdrawals_provider_check
  CHECK (provider IN ('flutterwave','paystack','manual'));
ALTER TABLE wallet_withdrawals DROP CONSTRAINT IF EXISTS wallet_withdrawals_manual_shape;
ALTER TABLE wallet_withdrawals ADD CONSTRAINT wallet_withdrawals_manual_shape CHECK (
  provider <> 'manual' OR (
    status IN ('requested','completed','rejected','failed')
    AND fee = 0 AND net_amount = amount
    AND bank_name IS NOT NULL AND bank_code IS NOT NULL AND account_name IS NOT NULL
    AND account_last4 ~ '^[0-9]{4}$'
    AND (status NOT IN ('completed','failed') OR (bank_reference IS NOT NULL AND length(btrim(bank_reference)) > 0))
    AND (status <> 'rejected' OR reject_reason IS NOT NULL)
    AND (status <> 'failed' OR (failure_reason IS NOT NULL AND failure_reference IS NOT NULL))));
-- One open request per member (also covers any older in-flight states).
DROP INDEX IF EXISTS wallet_withdrawals_one_inflight;
DROP INDEX IF EXISTS wallet_withdrawals_reconcile_idx;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_withdrawals_one_open
  ON wallet_withdrawals(user_id) WHERE status IN ('requested','pending','processing');
CREATE INDEX IF NOT EXISTS wallet_withdrawals_admin_list
  ON wallet_withdrawals(status, created_at) WHERE provider = 'manual';

-- 2. Status history: which admin made each change.
ALTER TABLE withdrawal_status_history ADD COLUMN IF NOT EXISTS changed_by uuid REFERENCES users(id);

-- 3. Ledger: a payout that bounced back is returned at most once too.
DROP INDEX IF EXISTS financial_ledger_withdrawal_once;
CREATE UNIQUE INDEX financial_ledger_withdrawal_once
  ON financial_ledger(transaction_type, reference_id)
  WHERE reference_type = 'wallet_withdrawal'
    AND transaction_type IN ('withdrawal_reserve','withdrawal_sent','withdrawal_fee','withdrawal_fee_reversal',
                             'withdrawal_release','withdrawal_failed_return');

-- 4. Payout accounts: no Paystack transfer recipient needed. Every new account waits 24h
--    (withdrawals_enabled_at); a replacement waits inactive (replaces_account_id) while the current
--    account keeps working, and takes over once verified and due. One waiting replacement per user.
ALTER TABLE withdrawal_accounts DROP CONSTRAINT IF EXISTS withdrawal_accounts_paystack_recipient;
DROP INDEX IF EXISTS withdrawal_accounts_one_pending_change;
CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_accounts_one_waiting ON withdrawal_accounts(user_id)
  WHERE NOT is_active AND deactivated_at IS NULL AND replaces_account_id IS NOT NULL
    AND status IN ('verified','pending_review');
CREATE INDEX IF NOT EXISTS withdrawal_accounts_switch_idx ON withdrawal_accounts(withdrawals_enabled_at)
  WHERE NOT is_active AND deactivated_at IS NULL AND replaces_account_id IS NOT NULL AND status = 'verified';

COMMIT;

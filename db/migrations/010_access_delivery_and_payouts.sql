BEGIN;

-- Access delivery and the 30-day earnings hold (agreed rules):
--  * the 30 days start when access is DELIVERED (invite marked sent, or instantly for shared login);
--  * a joiner who stays silent 72h after delivery is treated as having working access;
--  * problems give the sharer 24h to fix, then the joiner chooses wait / leave (refund) / SplitRush case;
--  * refunds go to the SplitRush wallet; late refunds become a sharer debt recovered from earnings;
--  * every bank withdrawal is reviewed by an admin and only sent while PAYOUTS_ENABLED=true.

-- Memberships: where to send the invite, when access was delivered, and who confirmed it.
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS invite_email text;
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS confirmed_by text;
ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_confirmed_by_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_confirmed_by_check
  CHECK (confirmed_by IS NULL OR confirmed_by IN ('joiner','timeout'));
-- 'left': the joiner ended the seat after the sharer failed to fix access (unused time refunded).
ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_status_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_status_check CHECK (status IN
  ('pending_invitation','active','disputed','expired','closed','cancelled_no_delivery','refunded','left'));

-- The invite email the joiner chose at checkout travels with the payment until the seat exists.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS invite_email text;

-- Listings paused by SplitRush (several members reported the same problem) are resumed by an admin only.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS paused_reason text;

-- Several members reporting a problem on the same listing within 24h: one grouped case for admins.
CREATE TABLE IF NOT EXISTS access_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id),
  resolution_note text,
  listing_resumed boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_access_incident ON access_incidents (subscription_id) WHERE status = 'open';

-- Problem reports: what is wrong, the sharer's 24h fix deadline, the joiner's choice, the sharer's reply.
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS reason text;
ALTER TABLE access_interruptions DROP CONSTRAINT IF EXISTS access_interruptions_reason_check;
ALTER TABLE access_interruptions ADD CONSTRAINT access_interruptions_reason_check CHECK (reason IS NULL OR reason IN
  ('never_received','invite_missing','login_wrong','lost_access','wrong_plan','other'));
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS fix_deadline timestamptz;
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS joiner_choice text;
ALTER TABLE access_interruptions DROP CONSTRAINT IF EXISTS access_interruptions_joiner_choice_check;
ALTER TABLE access_interruptions ADD CONSTRAINT access_interruptions_joiner_choice_check
  CHECK (joiner_choice IS NULL OR joiner_choice IN ('wait','leave','escalate'));
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS joiner_choice_at timestamptz;
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS sharer_note text;
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS sharer_note_at timestamptz;
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS incident_id uuid REFERENCES access_incidents(id);
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS escalated_dispute_id uuid REFERENCES disputes(id);
CREATE INDEX IF NOT EXISTS idx_interruptions_open ON access_interruptions (membership_id) WHERE restored_at IS NULL;

-- Admin hold on a sharer's earning (hold/unhold only; never released before the agreed date).
ALTER TABLE protected_funds ADD COLUMN IF NOT EXISTS hold_reason text;
ALTER TABLE protected_funds ADD COLUMN IF NOT EXISTS held_by uuid REFERENCES users(id);
ALTER TABLE protected_funds ADD COLUMN IF NOT EXISTS held_at timestamptz;

-- Refunds are credited to the joiner's SplitRush wallet.
ALTER TABLE refunds ALTER COLUMN destination SET DEFAULT 'wallet';
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS credited_at timestamptz;

-- Money a sharer owes after a refund that came from earnings already released to their wallet.
-- 'pending' while the refund awaits admin approval, 'open' once the joiner was refunded.
CREATE TABLE IF NOT EXISTS sharer_debts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  refund_id uuid NOT NULL UNIQUE REFERENCES refunds(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  amount bigint NOT NULL CHECK (amount > 0),
  recovered_amount bigint NOT NULL DEFAULT 0 CHECK (recovered_amount >= 0 AND recovered_amount <= amount),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','open','settled','cancelled')),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_sharer_debts_owner ON sharer_debts (owner_id, status);

-- Wallet history entries for debt recovery and for refunds taken from a pending (held) earning.
ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_type_check;
ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_type_check CHECK (type IN
  ('funding','seat_payment','earning_pending','earning_available','platform_fee','withdrawal','withdrawal_reversal',
   'refund','adjustment','debt_recovery','earning_deduction'));

-- Withdrawals: requested -> admin review -> approved -> sent (only while PAYOUTS_ENABLED=true).
-- 'uncertain' means Flutterwave did not clearly accept or refuse the transfer; it is never retried
-- automatically and waits for the transfer webhook or an admin who checked the Flutterwave dashboard.
ALTER TABLE wallet_withdrawals DROP CONSTRAINT IF EXISTS wallet_withdrawals_status_check;
ALTER TABLE wallet_withdrawals ADD CONSTRAINT wallet_withdrawals_status_check CHECK (status IN
  ('pending_review','approved','processing','uncertain','successful','failed','reversed','rejected','cancelled','pending'));
ALTER TABLE wallet_withdrawals ALTER COLUMN status SET DEFAULT 'pending_review';
ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES users(id);
ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS review_note text;
CREATE INDEX IF NOT EXISTS idx_wallet_withdrawals_status ON wallet_withdrawals (status, created_at);

-- In-app notifications are also emailed (never containing login details).
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS emailed_at timestamptz;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS email_attempts int NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS email_error text;
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_email_queue ON notifications (created_at) WHERE emailed_at IS NULL;

COMMIT;

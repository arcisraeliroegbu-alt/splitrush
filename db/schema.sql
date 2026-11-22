-- Subscription-Sharing Platform: PostgreSQL schema (v2 spec). Money = BIGINT kobo. Times = TIMESTAMPTZ (UTC).
CREATE EXTENSION IF NOT EXISTS pgcrypto; -- provides gen_random_uuid()

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  full_name text NOT NULL,
  phone text,
  phone_verified boolean NOT NULL DEFAULT false,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('joiner','sharer','admin')),
  email_verified boolean NOT NULL DEFAULT false,
  email_verification_hash text,
  account_status text NOT NULL DEFAULT 'active' CHECK (account_status IN ('active','suspended','banned')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email)); -- case-insensitive unique email

CREATE TABLE owner_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  verification_status text NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified','pending','verified','rejected')),
  kyc_reference text,
  trust_tier text NOT NULL DEFAULT 'new' CHECK (trust_tier IN ('new','established','restricted','suspended','banned')),
  tier_override text CHECK (tier_override IN ('new','established','restricted','suspended','banned')),
  payout_account_reference text,            -- provider beneficiary reference, never raw bank details
  payout_account_changed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  eligibility_status text NOT NULL DEFAULT 'not_reviewed' CHECK (eligibility_status IN ('not_reviewed','approved','suspended','rejected')),
  sharing_rules text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE service_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id uuid NOT NULL REFERENCES services(id),
  plan_tier text NOT NULL,
  terms_url text NOT NULL,
  clause_reference text NOT NULL,
  sharing_allowed boolean NOT NULL,
  unrelated_users_allowed boolean NOT NULL,
  commercial_allowed boolean NOT NULL,
  invitations_supported boolean NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES users(id),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  next_review_at timestamptz NOT NULL DEFAULT now() + interval '6 months'
);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  service_id uuid NOT NULL REFERENCES services(id),
  title text NOT NULL,
  description text,
  plan_price bigint NOT NULL CHECK (plan_price > 0),
  currency text NOT NULL DEFAULT 'NGN',
  billing_period text NOT NULL DEFAULT '30_days',
  total_seats int NOT NULL CHECK (total_seats > 0),
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','active','paused','closed')),
  approval_mode text NOT NULL DEFAULT 'automatic' CHECK (approval_mode IN ('automatic','manual')),
  provider_attestation_at timestamptz,
  access_instructions text,               -- instructions only; passwords are never stored
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE seat_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  user_id uuid NOT NULL REFERENCES users(id),
  type text NOT NULL CHECK (type IN ('checkout','approval_hold','payment_hold')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending_payment_hold','converted','expired','cancelled','manual_review')),
  expires_at timestamptz NOT NULL,
  hard_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- A user can hold at most one live reservation per listing (extra safety beside row locks).
CREATE UNIQUE INDEX one_live_reservation ON seat_reservations (subscription_id, user_id) WHERE status IN ('active','pending_payment_hold');

CREATE TABLE join_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  user_id uuid NOT NULL REFERENCES users(id),
  reservation_id uuid NOT NULL REFERENCES seat_reservations(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','paid','cancelled')),
  sharer_deadline timestamptz NOT NULL,
  approved_at timestamptz,
  payment_deadline timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  user_id uuid NOT NULL REFERENCES users(id),
  sharer_id uuid NOT NULL REFERENCES users(id),
  payment_id uuid,
  status text NOT NULL CHECK (status IN ('pending_invitation','active','disputed','expired','closed','cancelled_no_delivery','refunded')),
  fulfilment_status text NOT NULL DEFAULT 'awaiting_invitation' CHECK (fulfilment_status IN
    ('awaiting_invitation','invitation_overdue','invited','access_confirmed','access_unconfirmed','interrupted','restored','failed')),
  start_date timestamptz NOT NULL,
  end_date timestamptz NOT NULL,
  invitation_deadline timestamptz NOT NULL,
  invitation_sent_at timestamptz,
  access_confirmed_at timestamptz,
  confirm_reminders int NOT NULL DEFAULT 0,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Prevent a user holding two live memberships on the same listing.
CREATE UNIQUE INDEX one_live_membership ON memberships (subscription_id, user_id) WHERE status IN ('pending_invitation','active','disputed');

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  invitation_status text NOT NULL DEFAULT 'pending' CHECK (invitation_status IN ('pending','sent','accepted','failed')),
  sent_at timestamptz,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE access_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  check_type text NOT NULL CHECK (check_type IN ('initial','day10','day20','expiry')),
  due_at timestamptz NOT NULL,
  response text CHECK (response IN ('yes','no','no_response')),
  responded_at timestamptz,
  UNIQUE (membership_id, check_type, due_at)
);
CREATE TABLE access_interruptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  reported_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz NOT NULL,
  restored_at timestamptz,
  source text NOT NULL CHECK (source IN ('joiner_report','pulse_check','dispute','removal')),
  description text,
  evidence_reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE renewal_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  user_id uuid NOT NULL REFERENCES users(id),
  amount bigint NOT NULL CHECK (amount >= 0),
  currency text NOT NULL DEFAULT 'NGN',
  payment_reference text UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  membership_id uuid REFERENCES memberships(id),
  reservation_id uuid REFERENCES seat_reservations(id),
  renewal_order_id uuid REFERENCES renewal_orders(id),
  purpose text NOT NULL CHECK (purpose IN ('new','renewal')),
  flutterwave_reference text NOT NULL UNIQUE,          -- unique tx_ref we generate
  flutterwave_transaction_id text,
  checkout_link text,
  amount bigint NOT NULL CHECK (amount >= 0),          -- verified amount in kobo
  currency text NOT NULL DEFAULT 'NGN',
  platform_fee bigint NOT NULL CHECK (platform_fee >= 0),
  owner_earning bigint NOT NULL CHECK (owner_earning >= 0),
  processor_fee bigint NOT NULL DEFAULT 0 CHECK (processor_fee >= 0),
  status text NOT NULL DEFAULT 'initialized' CHECK (status IN
    ('initialized','pending','successful','failed','abandoned','partially_refunded','refunded','reversed','flagged')),
  needs_manual_review boolean NOT NULL DEFAULT false,
  payment_method text NOT NULL DEFAULT 'flutterwave_checkout' CHECK (payment_method IN ('flutterwave_checkout','wallet','bank_transfer')),
  virtual_account_number text,
  virtual_account_bank text,
  virtual_account_expiry timestamptz,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE memberships ADD CONSTRAINT memberships_payment_fk FOREIGN KEY (payment_id) REFERENCES payments(id);

CREATE TABLE payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'NGN',
  bank_account_reference text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','under_review','approved','processing','paid','rejected','failed')),
  reference text NOT NULL UNIQUE,
  idempotency_key text UNIQUE,
  processed_by uuid REFERENCES users(id),
  processed_at timestamptz,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One row per verified payment/period: the sharer's earnings held until release conditions are met.
CREATE TABLE protected_funds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL UNIQUE REFERENCES payments(id),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  owner_id uuid NOT NULL REFERENCES users(id),
  gross_amount bigint NOT NULL CHECK (gross_amount >= 0),
  platform_fee bigint NOT NULL CHECK (platform_fee >= 0),
  owner_amount bigint NOT NULL CHECK (owner_amount >= 0),
  fee_recovered bigint NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'NGN',
  status text NOT NULL DEFAULT 'protected' CHECK (status IN
    ('protected','disputed','refund_pending','partially_refunded','eligible','released','reversed','on_hold')),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  release_eligible_at timestamptz NOT NULL,
  released_at timestamptz,
  payout_id uuid REFERENCES payouts(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  joiner_id uuid NOT NULL REFERENCES users(id),
  sharer_id uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL CHECK (reason IN ('no_access','access_stopped','removed_by_sharer','sharer_cancelled_subscription','wrong_plan_or_service','other_fulfilment_failure')),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_sharer' CHECK (status IN
    ('opened','awaiting_sharer','under_review','awaiting_evidence','decided','appealed','closed','late_rejected')),
  tier text NOT NULL DEFAULT 'standard' CHECK (tier IN ('automatic','standard','full_review')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  response_deadline timestamptz NOT NULL,
  sharer_responded_at timestamptz,
  final_window_deadline timestamptz NOT NULL,
  is_late_dispute boolean NOT NULL DEFAULT false,
  reopened_by_admin uuid REFERENCES users(id),
  reopening_reason text,
  assigned_admin uuid REFERENCES users(id),
  appeal_requested_at timestamptz,
  appeal_reason text,
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES payments(id),
  membership_id uuid REFERENCES memberships(id),
  dispute_id uuid REFERENCES disputes(id),
  requested_by uuid REFERENCES users(id),
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'NGN',
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending_admin' CHECK (status IN ('pending_admin','approved','processing','completed','failed','rejected')),
  destination text NOT NULL DEFAULT 'original',
  idempotency_key text NOT NULL UNIQUE,                -- guarantees a refund is never created twice
  flutterwave_refund_id text,
  approved_by uuid REFERENCES users(id),
  processed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE dispute_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id uuid NOT NULL REFERENCES disputes(id),
  sender_id uuid NOT NULL REFERENCES users(id),
  message text NOT NULL,
  attachment_reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE dispute_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id uuid NOT NULL REFERENCES disputes(id),
  decision text NOT NULL CHECK (decision IN ('full','partial','none')),
  decided_by_type text NOT NULL CHECK (decided_by_type IN ('auto','admin')),
  total_hours int NOT NULL,
  unfulfilled_hours int NOT NULL,
  original_amount bigint NOT NULL,
  refund_amount bigint NOT NULL,
  admin_reason text NOT NULL,
  admin_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE dispute_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id uuid NOT NULL REFERENCES disputes(id),
  actor_id uuid REFERENCES users(id),
  event_type text NOT NULL,
  event_details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sharer_strikes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  dispute_id uuid REFERENCES disputes(id),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '90 days'
);
CREATE TABLE risk_flags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  flag_type text NOT NULL,
  source text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  reviewed_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only financial ledger. Convention: value moves FROM debit_account TO credit_account.
CREATE TABLE financial_ledger (
  id bigserial PRIMARY KEY,
  transaction_type text NOT NULL,
  reference_type text NOT NULL,
  reference_id uuid NOT NULL,
  debit_account text NOT NULL,
  credit_account text NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'NGN',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION forbid_changes() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END; $$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_append_only BEFORE UPDATE OR DELETE ON financial_ledger FOR EACH ROW EXECUTE FUNCTION forbid_changes();

-- Platform wallets. Money is stored as integer kobo. Available and reserved balances are
-- changed only under row locks inside database transactions.
CREATE TABLE wallets (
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
CREATE TABLE wallet_transactions (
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
CREATE TRIGGER wallet_tx_append_only BEFORE UPDATE OR DELETE ON wallet_transactions FOR EACH ROW EXECUTE FUNCTION forbid_changes();
CREATE UNIQUE INDEX wallet_tx_reference_unique ON wallet_transactions(reference);

CREATE TABLE flutterwave_virtual_accounts (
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
CREATE INDEX flutterwave_virtual_accounts_user_idx ON flutterwave_virtual_accounts(user_id, account_type);

CREATE TABLE withdrawal_accounts (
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

CREATE TABLE wallet_withdrawals (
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

CREATE TABLE idempotency_keys (
  key text NOT NULL,
  user_id uuid NOT NULL,
  scope text NOT NULL,
  request_hash text NOT NULL,
  response_status int,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (key, user_id)
);
CREATE TABLE webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  processing_status text NOT NULL DEFAULT 'received' CHECK (processing_status IN ('received','processed','failed')),
  payload jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, provider_event_id)                 -- duplicate webhooks hit this constraint
);
CREATE TABLE platform_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  user_id uuid,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_changes();
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  type text NOT NULL,
  message text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_reservations_expiry ON seat_reservations (status, expires_at);
CREATE INDEX idx_payments_status ON payments (status, created_at);
CREATE INDEX idx_memberships_end ON memberships (status, end_date);
CREATE INDEX idx_funds_release ON protected_funds (status, release_eligible_at);
CREATE INDEX idx_disputes_status ON disputes (status, response_deadline);

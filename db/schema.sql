-- Subscription-Sharing Platform: PostgreSQL schema (v2 spec). Money = BIGINT kobo. Times = TIMESTAMPTZ (UTC).
CREATE EXTENSION IF NOT EXISTS pgcrypto; -- provides gen_random_uuid()

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  username text,
  first_name text,
  last_name text,
  profile_picture_url text,
  full_name text NOT NULL,
  phone text,
  phone_verified boolean NOT NULL DEFAULT false,
  password_hash text,
  role text NOT NULL CHECK (role IN ('user','admin')),
  email_verified boolean NOT NULL DEFAULT false,
  email_verification_hash text,
  email_verification_expires_at timestamptz,
  token_version integer NOT NULL DEFAULT 0,
  account_status text NOT NULL DEFAULT 'active' CHECK (account_status IN ('active','suspended','banned')),
  suspension_reason text,
  suspended_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email)); -- case-insensitive unique email
CREATE UNIQUE INDEX users_username_unique ON users (lower(username)) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX users_phone_unique ON users (phone) WHERE phone IS NOT NULL;

CREATE TABLE google_oauth_sessions (
  sid varchar NOT NULL PRIMARY KEY,
  sess json NOT NULL,
  expire timestamp(6) NOT NULL
);
CREATE INDEX google_oauth_sessions_expire_idx ON google_oauth_sessions(expire);

CREATE TABLE oauth_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('google')),
  provider_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider, provider_user_id)
);

CREATE TABLE password_reset_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens(user_id) WHERE used_at IS NULL;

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

CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  slug text NOT NULL UNIQUE,
  description text,
  icon_path text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  slug text NOT NULL,
  description text,
  category_id uuid REFERENCES categories(id) ON DELETE SET NULL,
  logo_path text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  invitation_sharing_allowed boolean NOT NULL DEFAULT false,
  credential_sharing_allowed boolean NOT NULL DEFAULT false,
  eligibility_status text NOT NULL DEFAULT 'not_reviewed' CHECK (eligibility_status IN ('not_reviewed','approved','suspended','rejected')),
  sharing_rules text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX services_slug_unique ON services (lower(slug));
CREATE INDEX services_category_status_idx ON services(category_id, status);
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
  credential_sharing_allowed boolean NOT NULL DEFAULT false,
  reviewer_id uuid NOT NULL REFERENCES users(id),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  next_review_at timestamptz NOT NULL DEFAULT now() + interval '6 months'
);

CREATE TABLE subscription_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id uuid NOT NULL REFERENCES services(id),
  name text NOT NULL,
  description text,
  billing_period text NOT NULL DEFAULT 'monthly' CHECK (billing_period IN ('monthly','quarterly','yearly','one_time')),
  duration_days integer NOT NULL DEFAULT 30 CHECK (duration_days BETWEEN 1 AND 366),
  default_price bigint NOT NULL CHECK (default_price > 0),
  max_member_seats integer NOT NULL CHECK (max_member_seats > 0),
  sharing_methods text[] NOT NULL DEFAULT ARRAY['invitation']::text[]
    CHECK (cardinality(sharing_methods) > 0 AND sharing_methods <@ ARRAY['invitation','credentials']::text[]),
  restrictions text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(service_id, name)
);
CREATE INDEX subscription_plans_service_status_idx ON subscription_plans(service_id, status);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid REFERENCES users(id),
  ownership_type text NOT NULL DEFAULT 'member' CHECK (ownership_type IN ('member','official')),
  service_id uuid NOT NULL REFERENCES services(id),
  plan_id uuid REFERENCES subscription_plans(id) ON DELETE SET NULL,
  title text NOT NULL,
  description text,
  plan_price bigint NOT NULL CHECK (plan_price > 0),
  original_price bigint CHECK (original_price IS NULL OR original_price >= plan_price),
  currency text NOT NULL DEFAULT 'NGN',
  billing_period text NOT NULL DEFAULT '30_days',
  total_seats int NOT NULL CHECK (total_seats > 0),
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','active','paused','closed','archived')),
  approval_status text NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending','changes_requested','approved','rejected')),
  sharing_method text NOT NULL DEFAULT 'invitation' CHECK (sharing_method IN ('invitation','credentials')),
  is_featured boolean NOT NULL DEFAULT false,
  approval_mode text NOT NULL DEFAULT 'automatic' CHECK (approval_mode IN ('automatic','manual')),
  member_whatsapp_enabled boolean NOT NULL DEFAULT false,  -- 023: paid members of a live seat may WhatsApp the sharer
  provider_attestation_at timestamptz,
  provider_attestation_text text,
  access_instructions text,               -- instructions only; passwords are never stored
  paused_reason text,                     -- 'group_report': paused by SplitRush, resumed by an admin only
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subscriptions_owner_type_check CHECK ((ownership_type = 'member' AND owner_id IS NOT NULL)
      OR (ownership_type = 'official' AND owner_id IS NULL))
);
CREATE INDEX subscriptions_admin_status_idx ON subscriptions(approval_status, status, created_at DESC);
CREATE INDEX subscriptions_service_plan_idx ON subscriptions(service_id, plan_id);
CREATE INDEX subscriptions_featured_idx ON subscriptions(is_featured) WHERE is_featured = true;

CREATE TABLE listing_approval_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  admin_id uuid NOT NULL REFERENCES users(id),
  decision text NOT NULL CHECK (decision IN ('approved','rejected','changes_requested','paused','resumed')),
  feedback text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX listing_approval_history_listing_idx ON listing_approval_history(subscription_id, created_at DESC);

CREATE TABLE listing_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  uploaded_by uuid NOT NULL REFERENCES users(id),
  storage_key text NOT NULL UNIQUE,
  original_name text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg','image/png','application/pdf')),
  file_size integer NOT NULL CHECK (file_size > 0 AND file_size <= 5242880),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX listing_evidence_listing_idx ON listing_evidence(subscription_id, created_at DESC);

CREATE TABLE listing_bookmarks (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, subscription_id)
);
CREATE INDEX listing_bookmarks_listing_idx ON listing_bookmarks(subscription_id);

CREATE TABLE subscription_credentials (
  subscription_id uuid PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
  ciphertext bytea NOT NULL,
  nonce bytea NOT NULL,
  auth_tag bytea NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  updated_by uuid NOT NULL REFERENCES users(id),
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
  sharer_id uuid REFERENCES users(id),
  payment_id uuid,
  status text NOT NULL CHECK (status IN ('pending_invitation','active','disputed','expired','closed','cancelled_no_delivery','refunded','left')),
  fulfilment_status text NOT NULL DEFAULT 'awaiting_invitation' CHECK (fulfilment_status IN
    ('awaiting_invitation','invitation_overdue','invited','access_confirmed','access_unconfirmed','interrupted','restored','failed')),
  start_date timestamptz NOT NULL,
  end_date timestamptz NOT NULL,
  invitation_deadline timestamptz NOT NULL,
  invitation_sent_at timestamptz,
  access_confirmed_at timestamptz,
  confirm_reminders int NOT NULL DEFAULT 0,
  invite_email text,                        -- where the sharer sends the invite (chosen at checkout)
  delivered_at timestamptz,                 -- access delivered: the 30 days start here
  confirmed_by text CHECK (confirmed_by IS NULL OR confirmed_by IN ('joiner','timeout')),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Prevent a user holding two live memberships on the same listing.
CREATE UNIQUE INDEX one_live_membership ON memberships (subscription_id, user_id) WHERE status IN ('pending_invitation','active','disputed');

CREATE TABLE credential_access_audit (
  id bigserial PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  user_id uuid NOT NULL REFERENCES users(id),
  accessed_at timestamptz NOT NULL DEFAULT now(),
  ip_address inet,
  user_agent text
);
CREATE INDEX credential_access_audit_listing_idx ON credential_access_audit(subscription_id, accessed_at DESC);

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
  reason text CHECK (reason IS NULL OR reason IN ('never_received','invite_missing','login_wrong','lost_access','wrong_plan','other')),
  fix_deadline timestamptz,                 -- sharer has 24h to restore access
  joiner_choice text CHECK (joiner_choice IS NULL OR joiner_choice IN ('wait','leave','escalate')),
  joiner_choice_at timestamptz,
  sharer_note text,
  sharer_note_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_interruptions_open ON access_interruptions (membership_id) WHERE restored_at IS NULL;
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
  seat_price bigint CHECK (seat_price IS NULL OR seat_price >= 0),
  terms_accepted_at timestamptz,
  cancelled_at timestamptz,
  status text NOT NULL DEFAULT 'initialized' CHECK (status IN
    ('initialized','pending','successful','failed','abandoned','partially_refunded','refunded','reversed','flagged')),
  needs_manual_review boolean NOT NULL DEFAULT false,
  payment_method text NOT NULL DEFAULT 'flutterwave_checkout' CHECK (payment_method IN ('flutterwave_checkout','wallet','bank_transfer')),
  virtual_account_number text,
  virtual_account_bank text,
  virtual_account_expiry timestamptz,
  virtual_account_amount bigint CHECK (virtual_account_amount IS NULL OR virtual_account_amount >= 0),
  verified_at timestamptz,
  invite_email text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE memberships ADD CONSTRAINT memberships_payment_fk FOREIGN KEY (payment_id) REFERENCES payments(id);

CREATE TABLE payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid REFERENCES users(id),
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
  owner_id uuid REFERENCES users(id),          -- NULL for Official Store payments (migration 006)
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
  hold_reason text,                         -- admin hold (never an early release)
  held_by uuid REFERENCES users(id),
  held_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  joiner_id uuid NOT NULL REFERENCES users(id),
  sharer_id uuid REFERENCES users(id),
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
  destination text NOT NULL DEFAULT 'wallet',           -- refunds are credited to the SplitRush wallet
  credited_at timestamptz,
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
  funding_hold_balance bigint NOT NULL DEFAULT 0 CHECK (funding_hold_balance >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','frozen')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE wallet_transactions (
  id bigserial PRIMARY KEY,
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  user_id uuid NOT NULL REFERENCES users(id),
  type text NOT NULL CHECK (type IN ('funding','seat_payment','earning_pending','earning_available','platform_fee','withdrawal','withdrawal_reversal','refund','adjustment','debt_recovery','earning_deduction')),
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

CREATE TABLE wallet_funding_attempts (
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
CREATE INDEX wallet_funding_attempts_capacity_idx ON wallet_funding_attempts(user_id, expires_at)
  WHERE status IN ('creating','pending');
CREATE INDEX wallet_funding_attempts_status_idx ON wallet_funding_attempts(status, expires_at);

CREATE TABLE flutterwave_payout_subaccounts (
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
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN
    ('pending_review','approved','processing','uncertain','successful','failed','reversed','rejected','cancelled','pending')),
  reference text NOT NULL UNIQUE,
  idempotency_key text NOT NULL,
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  review_note text,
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
  emailed_at timestamptz,
  email_attempts int NOT NULL DEFAULT 0,
  email_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_notifications_user ON notifications (user_id, created_at DESC);
CREATE INDEX idx_notifications_email_queue ON notifications (created_at) WHERE emailed_at IS NULL;

CREATE INDEX idx_reservations_expiry ON seat_reservations (status, expires_at);
CREATE INDEX idx_payments_status ON payments (status, created_at);
CREATE INDEX idx_memberships_end ON memberships (status, end_date);
CREATE INDEX idx_funds_release ON protected_funds (status, release_eligible_at);
CREATE INDEX idx_disputes_status ON disputes (status, response_deadline);

-- 009: Payout Subaccount deposits and webhook audit fields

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

-- Access delivery and payouts (migration 010) -------------------------------------------------
-- Several members reporting a problem on the same listing within 24h: one grouped admin case.
CREATE TABLE access_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id),
  resolution_note text,
  listing_resumed boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX one_open_access_incident ON access_incidents (subscription_id) WHERE status = 'open';
ALTER TABLE access_interruptions ADD COLUMN incident_id uuid REFERENCES access_incidents(id);
ALTER TABLE access_interruptions ADD COLUMN escalated_dispute_id uuid REFERENCES disputes(id);

-- Money a sharer owes after a refund that came from earnings already released to their wallet.
CREATE TABLE sharer_debts (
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
CREATE INDEX idx_sharer_debts_owner ON sharer_debts (owner_id, status);
CREATE INDEX idx_wallet_withdrawals_status ON wallet_withdrawals (status, created_at);

-- Profit-share pricing, invite links and the Earnings balance (migration 011) ----------------------
-- Profit-share pricing, a third access method (invite links) and a separate sharer Earnings balance.
-- Existing listings keep their stored prices (pricing_model = 'legacy'); they are never recalculated.
-- Existing access methods map one-to-one: 'invitation' = Invited, 'credentials' = Password.

-- Access methods: 'invitation' (sharer invites the member), 'credentials' (encrypted shared login),
-- 'invite_link' (encrypted join link revealed to paid members). Approved per service at terms review.
ALTER TABLE services ADD COLUMN IF NOT EXISTS invite_link_sharing_allowed boolean NOT NULL DEFAULT false;
ALTER TABLE service_reviews ADD COLUMN IF NOT EXISTS invite_links_allowed boolean NOT NULL DEFAULT false;

-- Plans: the full ("original") subscription price, set by an admin, and an optional region.
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS original_price bigint;
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_original_price_check;
ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_original_price_check CHECK (original_price IS NULL OR original_price > 0);
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS region text;
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_sharing_methods_check;
ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_sharing_methods_check
  CHECK (cardinality(sharing_methods) > 0 AND sharing_methods <@ ARRAY['invitation','credentials','invite_link']::text[]);

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_sharing_method_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_sharing_method_check
  CHECK (sharing_method IN ('invitation','credentials','invite_link'));

-- Pricing snapshot for profit-share listings (kobo / basis points). Calculated only by the server.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pricing_model text NOT NULL DEFAULT 'legacy';
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_pricing_model_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_pricing_model_check CHECK (pricing_model IN ('legacy','profit_share'));
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_bps integer;               -- sharer profit % (2500 = 25%)
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS original_cost bigint;             -- plan price snapshot
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS gross_profit bigint;              -- selling price - original cost
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_fee_bps integer;           -- SplitRush share of profit (1000 = 10%)
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_fee_per_seat bigint;       -- taken from each seat's earning
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_fee_total bigint;          -- per seat x sellable seats
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS net_profit bigint;                -- gross profit - profit fee
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS selling_price bigint;             -- seat price x sellable seats
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS sellable_seats integer;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pricing_review_required boolean NOT NULL DEFAULT false;
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_profit_share_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_profit_share_check CHECK (
  pricing_model = 'legacy' OR (
    profit_bps BETWEEN 1500 AND 2500 AND original_cost > 0 AND gross_profit >= 0 AND profit_fee_bps >= 0
    AND profit_fee_per_seat >= 0 AND profit_fee_total = profit_fee_per_seat * sellable_seats
    AND net_profit = gross_profit - profit_fee_total AND sellable_seats > 0
    AND selling_price = plan_price * sellable_seats AND gross_profit = selling_price - original_cost
    AND total_seats = sellable_seats AND profit_fee_per_seat <= plan_price));
-- Existing member listings keep their prices but are flagged so an admin can re-price them deliberately.
UPDATE subscriptions SET pricing_review_required = true
 WHERE pricing_model = 'legacy' AND status IN ('active','pending_review','paused') AND pricing_review_required = false;

-- Separate balances: 'spending' (top-ups, refunds; pays for seats) and 'earnings' (released sharer
-- earnings; withdraw only). Held earnings stay in pending_balance until release.
ALTER TABLE wallets ADD COLUMN IF NOT EXISTS earnings_balance bigint NOT NULL DEFAULT 0;
ALTER TABLE wallets DROP CONSTRAINT IF EXISTS wallets_earnings_balance_check;
ALTER TABLE wallets ADD CONSTRAINT wallets_earnings_balance_check CHECK (earnings_balance >= 0);
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS balance_type text NOT NULL DEFAULT 'spending';
ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_balance_type_check;
ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_balance_type_check CHECK (balance_type IN ('spending','earnings'));
ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'spending';
ALTER TABLE wallet_withdrawals DROP CONSTRAINT IF EXISTS wallet_withdrawals_source_check;
ALTER TABLE wallet_withdrawals ADD CONSTRAINT wallet_withdrawals_source_check CHECK (source IN ('spending','earnings'));
-- History rows that belong to earnings (no money moves; labels only).
UPDATE wallet_transactions SET balance_type = 'earnings'
 WHERE balance_type = 'spending' AND type IN ('earning_pending','earning_available','debt_recovery','earning_deduction');

CREATE INDEX IF NOT EXISTS idx_subscriptions_pricing_review ON subscriptions (pricing_review_required) WHERE pricing_review_required;

-- ---- migration 012: the plan "suggested price" is no longer used (prices come from original_price) ----
ALTER TABLE subscription_plans ALTER COLUMN default_price DROP NOT NULL;

-- ---- migration 013: held transfers resolved by admins; reconciliation back-off ----

-- 1. Transfers held for review can now be resolved by an admin (credit to the payer's wallet, or
--    record that the money was returned outside SplitRush). Who/when/why is kept on the row.
--    received_amount: what Flutterwave verified when a seat payment was flagged.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS received_amount bigint;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolution text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES users(id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS resolution_note text;
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_received_amount_check;
ALTER TABLE payments ADD CONSTRAINT payments_received_amount_check CHECK (received_amount IS NULL OR received_amount >= 0);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_resolution_check;
ALTER TABLE payments ADD CONSTRAINT payments_resolution_check CHECK (resolution IS NULL OR resolution IN ('credited_to_wallet','returned_externally'));

ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolution text;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES users(id);
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS resolution_note text;
ALTER TABLE wallet_funding_attempts DROP CONSTRAINT IF EXISTS wallet_funding_attempts_resolution_check;
ALTER TABLE wallet_funding_attempts ADD CONSTRAINT wallet_funding_attempts_resolution_check CHECK (resolution IS NULL OR resolution IN ('credited_to_wallet','returned_externally'));
ALTER TABLE wallet_funding_attempts DROP CONSTRAINT IF EXISTS wallet_funding_attempts_status_check;
ALTER TABLE wallet_funding_attempts ADD CONSTRAINT wallet_funding_attempts_status_check CHECK (status IN
  ('creating','pending','successful','failed','expired','cancelled','manual_review','returned'));

-- 4. What Flutterwave reports for a credited deposit (paid amount and its fee), for reconciling
--    against settlements. Kept as data only: who bears the fee is not assumed in the ledger.
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS provider_paid_amount bigint;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS provider_fee bigint;

-- 2. Reconciliation back-off: when each record was last re-checked with Flutterwave, so the jobs
--    check the newest/still-payable records first and stop hammering dead ones.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS last_reconciled_at timestamptz;
ALTER TABLE wallet_funding_attempts ADD COLUMN IF NOT EXISTS last_reconciled_at timestamptz;
CREATE INDEX IF NOT EXISTS payments_reconcile_idx ON payments(status, created_at);
CREATE INDEX IF NOT EXISTS payments_flagged_idx ON payments(created_at) WHERE status = 'flagged';


-- ---------------------------------------------------------------------------------------------
-- 014_paystack_wallet_funding.sql (same DDL)
-- ---------------------------------------------------------------------------------------------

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


-- ---------------------------------------------------------------------------------------------
-- 015_contact_messages.sql (same DDL)
-- ---------------------------------------------------------------------------------------------

-- Contact form messages (design/FOOTER.md §12). Read by admins on /admin/messages; never shown to
-- other users. user_id is set when the sender was signed in. ip_address is kept for abuse checks
-- only (disclosed in the Privacy Policy).
CREATE TABLE IF NOT EXISTS contact_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  full_name varchar(100) NOT NULL CHECK (char_length(full_name) >= 2),
  email varchar(254) NOT NULL,
  category text NOT NULL CHECK (category IN ('general','subscription_access','payment','wallet_funding',
    'withdrawal','refund','dispute','account_security','other')),
  subject varchar(150) NOT NULL CHECK (char_length(subject) >= 3),
  message text NOT NULL CHECK (char_length(message) BETWEEN 20 AND 3000),
  reference varchar(60) CHECK (reference IS NULL OR reference ~ '^[A-Za-z0-9_-]{4,60}$'),
  ip_address inet,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','handled')),
  handled_by uuid REFERENCES users(id),
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contact_messages_status_idx ON contact_messages(status, created_at DESC);


-- ---------------------------------------------------------------------------------------------
-- 016_settings_and_payout_accounts.sql (same DDL)
-- ---------------------------------------------------------------------------------------------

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


-- ---- 017_legal_name_and_payout_review.sql (design/WITHDRAWALS.md Parts 4B-4D) ----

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


-- ---- 018_paystack_withdrawals.sql (design/WITHDRAWALS.md, Paystack Transfers) ----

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

-- 019: Manual withdrawals (design/WITHDRAWALS.md v2.0). Members request a withdrawal; the owner pays it
-- from the business bank, then approves it in admin with the bank's transfer reference. Paystack is
-- used only for the bank list and account-name lookup (no transfers, recipients or approval URL).
-- Older Flutterwave/Paystack rows stay as history. Idempotent; safe to run more than once.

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

-- 020: Email verification by a 6-digit code (owner decision, 2026-12-06). Replaces the 24-hour
-- verification link for password sign-ups: a code is emailed at sign-up, and the member must enter it
-- before using SplitRush. Google sign-ups stay verified by Google. Only a hash of each code is stored;
-- codes last 10 minutes, allow 5 tries and are single use. The old link columns on users are kept so
-- links already sent still work. Idempotent; safe to run more than once.

CREATE TABLE IF NOT EXISTS email_verification_codes (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  email text NOT NULL,                                  -- the address the code was sent to
  code_hash text NOT NULL,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_verification_codes_user_idx ON email_verification_codes(user_id, created_at DESC);


-- ---- 021_login_throttle.sql ----

-- 021: Sign-in throttling (security audit H3). Failed password sign-ins are counted per account and
-- per client IP in the database (so a restart or a second server does not reset them). After a few
-- free failures each further one makes the next attempt wait longer (2 s, 4 s, 8 s ... at most 15
-- minutes); an hour without failures starts the count again. Idempotent; safe to run more than once.

CREATE TABLE IF NOT EXISTS login_throttle (
  key text PRIMARY KEY,                       -- "a:" + sha256(email) or "i:" + client IP (/64 for IPv6); never raw emails
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_failed_at timestamptz NOT NULL DEFAULT now(),
  blocked_until timestamptz
);
CREATE INDEX IF NOT EXISTS login_throttle_last_failed_idx ON login_throttle(last_failed_at);


-- ---- 022_revoked_sessions.sql ----

-- 022: Logout ends the session on the server (security audit M1). Every session cookie carries its own
-- id; signing out records that id here and authenticate refuses it from then on, so a copied cookie no
-- longer works after logout. Rows are only needed until the cookie would have expired (8 hours).
-- Idempotent; safe to run more than once.

CREATE TABLE IF NOT EXISTS revoked_sessions (
  sid uuid PRIMARY KEY,                       -- the session id inside the signed cookie
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,            -- when the cookie would have expired anyway; the row can go after
  revoked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS revoked_sessions_expires_idx ON revoked_sessions(expires_at);


-- ---- 025_audit_fixes.sql ----

-- 1. Problem reports (H-1): automatic refunds count from a limited time before the report (started_at). An
--    earlier start the joiner claimed is kept here for an admin to decide; NULL when there is none.
ALTER TABLE access_interruptions ADD COLUMN IF NOT EXISTS claimed_started_at timestamptz;

-- 2. Admin sign-in code (M-8): a 6-digit emailed code, stored like the other "Confirm it's you" codes.
ALTER TABLE reauth_codes DROP CONSTRAINT IF EXISTS reauth_codes_purpose_check;
ALTER TABLE reauth_codes DROP CONSTRAINT IF EXISTS reauth_codes_purpose_allowed;
ALTER TABLE reauth_codes ADD CONSTRAINT reauth_codes_purpose_allowed
  CHECK (purpose IN ('payout_account','legal_name','pin_set','pin_reset','admin_login'));

-- 3. Admin sessions whose code was entered. sid is the session id inside the signed cookie; a row is only
--    needed until that cookie expires (8 hours).
CREATE TABLE IF NOT EXISTS admin_sessions (
  sid uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_sessions_expires_idx ON admin_sessions(expires_at);

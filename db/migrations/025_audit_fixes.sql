-- 025: Security audit fixes (audit/SECURITY_AUDIT_REPORT.md, 15 December 2026): H-1 and M-8.
-- Only adds; existing rows are unchanged. Idempotent; safe to run more than once.
BEGIN;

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

COMMIT;

-- 020: Email verification by a 6-digit code (owner decision, 2026-12-06). Replaces the 24-hour
-- verification link for password sign-ups: a code is emailed at sign-up, and the member must enter it
-- before using SplitRush. Google sign-ups stay verified by Google. Only a hash of each code is stored;
-- codes last 10 minutes, allow 5 tries and are single use. The old link columns on users are kept so
-- links already sent still work. Idempotent; safe to run more than once.
BEGIN;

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

COMMIT;

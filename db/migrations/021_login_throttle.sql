-- 021: Sign-in throttling (security audit H3). Failed password sign-ins are counted per account and
-- per client IP in the database (so a restart or a second server does not reset them). After a few
-- free failures each further one makes the next attempt wait longer (2 s, 4 s, 8 s ... at most 15
-- minutes); an hour without failures starts the count again. Idempotent; safe to run more than once.
BEGIN;

CREATE TABLE IF NOT EXISTS login_throttle (
  key text PRIMARY KEY,                       -- "a:" + sha256(email) or "i:" + client IP (/64 for IPv6); never raw emails
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_failed_at timestamptz NOT NULL DEFAULT now(),
  blocked_until timestamptz
);
CREATE INDEX IF NOT EXISTS login_throttle_last_failed_idx ON login_throttle(last_failed_at);

COMMIT;

-- 022: Logout ends the session on the server (security audit M1). Every session cookie carries its own
-- id; signing out records that id here and authenticate refuses it from then on, so a copied cookie no
-- longer works after logout. Rows are only needed until the cookie would have expired (8 hours).
-- Idempotent; safe to run more than once.
BEGIN;

CREATE TABLE IF NOT EXISTS revoked_sessions (
  sid uuid PRIMARY KEY,                       -- the session id inside the signed cookie
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,            -- when the cookie would have expired anyway; the row can go after
  revoked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS revoked_sessions_expires_idx ON revoked_sessions(expires_at);

COMMIT;

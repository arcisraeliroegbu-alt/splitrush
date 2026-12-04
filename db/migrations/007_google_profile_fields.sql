BEGIN;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS first_name text,
  ADD COLUMN IF NOT EXISTS last_name text,
  ADD COLUMN IF NOT EXISTS profile_picture_url text;

CREATE TABLE IF NOT EXISTS google_oauth_sessions (
  sid varchar NOT NULL PRIMARY KEY,
  sess json NOT NULL,
  expire timestamp(6) NOT NULL
);
CREATE INDEX IF NOT EXISTS google_oauth_sessions_expire_idx ON google_oauth_sessions(expire);

COMMIT;

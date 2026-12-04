BEGIN;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;

UPDATE users
SET role = 'user'
WHERE role IN ('joiner', 'sharer');

ALTER TABLE users
  ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin'));

INSERT INTO owner_profiles(user_id)
SELECT id FROM users
ON CONFLICT (user_id) DO NOTHING;

COMMIT;

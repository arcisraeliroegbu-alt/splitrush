BEGIN;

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

COMMIT;

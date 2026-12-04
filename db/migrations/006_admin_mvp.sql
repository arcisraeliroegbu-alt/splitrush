BEGIN;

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

INSERT INTO categories(name, slug, description) VALUES
  ('Streaming', 'streaming', 'Video and television subscriptions'),
  ('Music', 'music', 'Music and audio subscriptions'),
  ('Productivity', 'productivity', 'Work and productivity tools'),
  ('Education', 'education', 'Learning subscriptions'),
  ('Other', 'other', 'Other subscription services')
ON CONFLICT (slug) DO NOTHING;

ALTER TABLE services
  ADD COLUMN slug text,
  ADD COLUMN description text,
  ADD COLUMN category_id uuid REFERENCES categories(id) ON DELETE SET NULL,
  ADD COLUMN logo_path text,
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  ADD COLUMN invitation_sharing_allowed boolean NOT NULL DEFAULT false,
  ADD COLUMN credential_sharing_allowed boolean NOT NULL DEFAULT false;

UPDATE services
   SET slug = trim(both '-' FROM regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')) || '-' || left(id::text, 8)
 WHERE slug IS NULL;

ALTER TABLE services ALTER COLUMN slug SET NOT NULL;
CREATE UNIQUE INDEX services_slug_unique ON services (lower(slug));
CREATE INDEX services_category_status_idx ON services(category_id, status);

ALTER TABLE service_reviews
  ADD COLUMN credential_sharing_allowed boolean NOT NULL DEFAULT false;

UPDATE services sv
   SET invitation_sharing_allowed = COALESCE((
         SELECT sr.invitations_supported FROM service_reviews sr
          WHERE sr.service_id = sv.id ORDER BY sr.reviewed_at DESC LIMIT 1
       ), false),
       credential_sharing_allowed = COALESCE((
         SELECT sr.credential_sharing_allowed FROM service_reviews sr
          WHERE sr.service_id = sv.id ORDER BY sr.reviewed_at DESC LIMIT 1
       ), false);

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

ALTER TABLE subscriptions
  ALTER COLUMN owner_id DROP NOT NULL,
  ADD COLUMN ownership_type text NOT NULL DEFAULT 'member' CHECK (ownership_type IN ('member','official')),
  ADD COLUMN plan_id uuid REFERENCES subscription_plans(id) ON DELETE SET NULL,
  ADD COLUMN original_price bigint CHECK (original_price IS NULL OR original_price >= plan_price),
  ADD COLUMN is_featured boolean NOT NULL DEFAULT false,
  ADD COLUMN approval_status text NOT NULL DEFAULT 'pending'
    CHECK (approval_status IN ('pending','changes_requested','approved','rejected')),
  ADD COLUMN sharing_method text NOT NULL DEFAULT 'invitation'
    CHECK (sharing_method IN ('invitation','credentials')),
  ADD COLUMN provider_attestation_text text;

UPDATE subscriptions
   SET approval_status = CASE
     WHEN status IN ('active','paused','closed') THEN 'approved'
     ELSE 'pending'
   END;

ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_status_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_status_check
  CHECK (status IN ('pending_review','active','paused','closed','archived'));
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_owner_type_check
  CHECK ((ownership_type = 'member' AND owner_id IS NOT NULL)
      OR (ownership_type = 'official' AND owner_id IS NULL));
ALTER TABLE subscriptions ALTER COLUMN approval_status SET DEFAULT 'pending';
CREATE INDEX subscriptions_admin_status_idx ON subscriptions(approval_status, status, created_at DESC);
CREATE INDEX subscriptions_service_plan_idx ON subscriptions(service_id, plan_id);
CREATE INDEX subscriptions_featured_idx ON subscriptions(is_featured) WHERE is_featured = true;

ALTER TABLE memberships ALTER COLUMN sharer_id DROP NOT NULL;
ALTER TABLE protected_funds ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE disputes ALTER COLUMN sharer_id DROP NOT NULL;

ALTER TABLE users
  ADD COLUMN suspension_reason text,
  ADD COLUMN suspended_by uuid REFERENCES users(id);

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

COMMIT;

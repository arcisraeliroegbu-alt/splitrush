BEGIN;

-- Databases created from schema.sql before 2026-12-13 have the "member listings have an owner, Official
-- Store listings don't" rule under an automatic name (subscriptions_check1, as PostgreSQL numbered it);
-- databases built from the migrations have it as subscriptions_owner_type_check (006). Same rule; this
-- gives it the one name so every database matches. The rule is found by its definition, not its name.
-- Nothing changes where the name is already right.
DO $$
DECLARE
  old_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'subscriptions'::regclass AND conname = 'subscriptions_owner_type_check') THEN
    SELECT conname INTO old_name FROM pg_constraint
     WHERE conrelid = 'subscriptions'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%owner_id IS NOT NULL%'
       AND pg_get_constraintdef(oid) LIKE '%owner_id IS NULL%'
     LIMIT 1;
    IF old_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE subscriptions RENAME CONSTRAINT %I TO subscriptions_owner_type_check', old_name);
    ELSE
      ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_owner_type_check
        CHECK ((ownership_type = 'member' AND owner_id IS NOT NULL) OR (ownership_type = 'official' AND owner_id IS NULL));
    END IF;
  END IF;
END $$;

COMMIT;

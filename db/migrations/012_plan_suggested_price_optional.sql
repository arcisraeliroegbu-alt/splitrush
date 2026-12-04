BEGIN;

-- The plan "suggested price" (default_price) is no longer used: seat prices are calculated from
-- subscription_plans.original_price (migration 011). The column becomes optional so new plans don't
-- need it. Existing values are kept (nothing is deleted); its CHECK (> 0) still applies when set.
ALTER TABLE subscription_plans ALTER COLUMN default_price DROP NOT NULL;

COMMIT;

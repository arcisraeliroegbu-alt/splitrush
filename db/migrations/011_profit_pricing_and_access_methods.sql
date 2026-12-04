BEGIN;

-- Profit-share pricing, a third access method (invite links) and a separate sharer Earnings balance.
-- Existing listings keep their stored prices (pricing_model = 'legacy'); they are never recalculated.
-- Existing access methods map one-to-one: 'invitation' = Invited, 'credentials' = Password.

-- Access methods: 'invitation' (sharer invites the member), 'credentials' (encrypted shared login),
-- 'invite_link' (encrypted join link revealed to paid members). Approved per service at terms review.
ALTER TABLE services ADD COLUMN IF NOT EXISTS invite_link_sharing_allowed boolean NOT NULL DEFAULT false;
ALTER TABLE service_reviews ADD COLUMN IF NOT EXISTS invite_links_allowed boolean NOT NULL DEFAULT false;

-- Plans: the full ("original") subscription price, set by an admin, and an optional region.
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS original_price bigint;
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_original_price_check;
ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_original_price_check CHECK (original_price IS NULL OR original_price > 0);
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS region text;
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_sharing_methods_check;
ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_sharing_methods_check
  CHECK (cardinality(sharing_methods) > 0 AND sharing_methods <@ ARRAY['invitation','credentials','invite_link']::text[]);

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_sharing_method_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_sharing_method_check
  CHECK (sharing_method IN ('invitation','credentials','invite_link'));

-- Pricing snapshot for profit-share listings (kobo / basis points). Calculated only by the server.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pricing_model text NOT NULL DEFAULT 'legacy';
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_pricing_model_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_pricing_model_check CHECK (pricing_model IN ('legacy','profit_share'));
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_bps integer;               -- sharer profit % (2500 = 25%)
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS original_cost bigint;             -- plan price snapshot
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS gross_profit bigint;              -- selling price - original cost
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_fee_bps integer;           -- SplitRush share of profit (1000 = 10%)
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_fee_per_seat bigint;       -- taken from each seat's earning
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS profit_fee_total bigint;          -- per seat x sellable seats
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS net_profit bigint;                -- gross profit - profit fee
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS selling_price bigint;             -- seat price x sellable seats
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS sellable_seats integer;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pricing_review_required boolean NOT NULL DEFAULT false;
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_profit_share_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_profit_share_check CHECK (
  pricing_model = 'legacy' OR (
    profit_bps BETWEEN 1500 AND 2500 AND original_cost > 0 AND gross_profit >= 0 AND profit_fee_bps >= 0
    AND profit_fee_per_seat >= 0 AND profit_fee_total = profit_fee_per_seat * sellable_seats
    AND net_profit = gross_profit - profit_fee_total AND sellable_seats > 0
    AND selling_price = plan_price * sellable_seats AND gross_profit = selling_price - original_cost
    AND total_seats = sellable_seats AND profit_fee_per_seat <= plan_price));
-- Existing member listings keep their prices but are flagged so an admin can re-price them deliberately.
UPDATE subscriptions SET pricing_review_required = true
 WHERE pricing_model = 'legacy' AND status IN ('active','pending_review','paused') AND pricing_review_required = false;

-- Separate balances: 'spending' (top-ups, refunds; pays for seats) and 'earnings' (released sharer
-- earnings; withdraw only). Held earnings stay in pending_balance until release.
ALTER TABLE wallets ADD COLUMN IF NOT EXISTS earnings_balance bigint NOT NULL DEFAULT 0;
ALTER TABLE wallets DROP CONSTRAINT IF EXISTS wallets_earnings_balance_check;
ALTER TABLE wallets ADD CONSTRAINT wallets_earnings_balance_check CHECK (earnings_balance >= 0);
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS balance_type text NOT NULL DEFAULT 'spending';
ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_balance_type_check;
ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_balance_type_check CHECK (balance_type IN ('spending','earnings'));
ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'spending';
ALTER TABLE wallet_withdrawals DROP CONSTRAINT IF EXISTS wallet_withdrawals_source_check;
ALTER TABLE wallet_withdrawals ADD CONSTRAINT wallet_withdrawals_source_check CHECK (source IN ('spending','earnings'));
-- History rows that belong to earnings (no money moves; labels only).
UPDATE wallet_transactions SET balance_type = 'earnings'
 WHERE balance_type = 'spending' AND type IN ('earning_pending','earning_available','debt_recovery','earning_deduction');

CREATE INDEX IF NOT EXISTS idx_subscriptions_pricing_review ON subscriptions (pricing_review_required) WHERE pricing_review_required;

COMMIT;

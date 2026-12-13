-- 023: "DM Vendor" (owner decision 2026-12-12). A sharer may let the paying members of a live seat open
-- WhatsApp to the phone number they registered with. Off by default: no phone is shown unless the
-- sharer switches it on for that offer. Official Store offers use SplitRush support instead.
-- Idempotent; safe to run more than once.
BEGIN;

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS member_whatsapp_enabled boolean NOT NULL DEFAULT false;

COMMIT;

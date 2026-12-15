-- 026: No extra wait for new sharers (owner decision, 2026-12-15). Every sharer's earning is released at the
-- end of the paid period + 48 hours. The setting stays on /admin/settings, at 0, so an admin can bring the
-- wait back for new sales. Earnings already on hold lose the extra days too; cases, unfixed problems, pending
-- refunds and admin holds still block release. Data only.
BEGIN;

UPDATE platform_settings SET value = '0'::jsonb, updated_at = now() WHERE key = 'new_tier_holdback_days';

UPDATE protected_funds SET release_eligible_at = period_end + interval '48 hours'
 WHERE owner_id IS NOT NULL AND status NOT IN ('eligible','released','reversed')
   AND release_eligible_at > period_end + interval '48 hours';

COMMIT;

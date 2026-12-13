// Lists payment webhooks that failed or got stuck (read-only; design/MONITORING.md).
//   npm run webhooks:failed            last 7 days
//   npm run webhooks:failed -- 30      last 30 days
// Shows provider, event type, status, attempts, the stored error code and the provider's reference;
// never the payload. Check each one against the provider dashboard and /admin/money before acting.
require('dotenv').config();
const db = require('../src/config/database');
const review = require('../src/services/webhookReviewService');

(async () => {
  const days = Math.min(Math.max(parseInt(process.argv[2], 10) || review.LOOKBACK_DAYS, 1), 365);
  const rows = await review.list(db, { days });
  if (!rows.length) console.log(`No failed or stuck webhook events in the last ${days} days.`);
  else {
    console.table(rows.map((r) => ({
      received: new Date(r.received_at).toISOString().replace('T', ' ').slice(0, 19),
      provider: r.provider,
      event: r.event_type,
      status: r.processing_status,
      attempts: r.attempts,
      error: r.last_error,
      reference: r.reference,
      id: r.id,
    })));
  }
  await db.pool.end();
})().catch(async (e) => {
  console.error('Could not read webhook events:', e.code || e.message);
  await db.pool.end().catch(() => {});
  process.exit(1);
});

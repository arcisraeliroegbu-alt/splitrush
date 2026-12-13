// Payment webhooks that need a person to look at them (design/MONITORING.md): events whose processing
// failed (Flutterwave/Paystack keep retrying for a while; a later success marks them processed), and
// events stuck at 'received' (the server stopped mid-way). Read-only: nothing here retries, credits or
// changes an event. Payloads are never returned in full: only the provider's reference is picked out.
const STUCK_AFTER = '30 minutes';
const LOOKBACK_DAYS = 7;          // older failures stop appearing in the daily summary (they stay in the table)

const NEEDS_REVIEW_SQL = `
  (processing_status = 'failed'
   OR (processing_status = 'received' AND received_at < now() - interval '${STUCK_AFTER}'))`;

// The rows, newest first. `received_at` is the last delivery (a retry moves it forward).
async function list(db, { days = LOOKBACK_DAYS, limit = 200 } = {}) {
  const { rows } = await db.query(
    `SELECT id, provider, event_type, processing_status, attempts, last_error,
            COALESCE(payload->'data'->>'reference', payload->'data'->>'tx_ref') AS reference,
            provider_event_id, received_at, processed_at
       FROM webhook_events
      WHERE ${NEEDS_REVIEW_SQL} AND received_at > now() - make_interval(days => $1)
      ORDER BY received_at DESC
      LIMIT $2`, [days, limit]);
  return rows;
}

// Counts per provider and event type for the daily summary (no references, no payloads).
async function summary(db, { days = LOOKBACK_DAYS } = {}) {
  const { rows } = await db.query(
    `SELECT provider, event_type, processing_status, count(*)::int AS count,
            count(*) FILTER (WHERE received_at > now() - interval '24 hours')::int AS last_day,
            min(received_at) AS oldest
       FROM webhook_events
      WHERE ${NEEDS_REVIEW_SQL} AND received_at > now() - make_interval(days => $1)
      GROUP BY provider, event_type, processing_status
      ORDER BY count(*) DESC`, [days]);
  const total = rows.reduce((n, r) => n + r.count, 0);
  const lastDay = rows.reduce((n, r) => n + r.last_day, 0);
  return { total, lastDay, groups: rows };
}

module.exports = { list, summary, LOOKBACK_DAYS, STUCK_AFTER };

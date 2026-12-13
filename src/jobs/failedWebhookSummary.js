// Daily (8:00 Lagos): if any payment webhook failed or got stuck in the last 7 days, tell the admins
// (bell + the usual notification email) and Sentry. Counts and event types only: no payloads, references
// or customer details. Details: `npm run webhooks:failed` (design/MONITORING.md).
const db = require('../config/database');
const notifications = require('../services/notificationService');
const review = require('../services/webhookReviewService');
const monitoring = require('../monitoring');

// Provider names and event types come from verified webhooks, but only plain characters go in a message.
const plain = (s) => String(s || 'unknown').replace(/[^\w.-]/g, '').slice(0, 60);

function message(s) {
  const parts = s.groups.slice(0, 6).map((g) => `${g.count} ${plain(g.provider)} ${plain(g.event_type)}${g.processing_status === 'received' ? ' (stuck)' : ''}`);
  if (s.groups.length > 6) parts.push('and others');
  return `${s.total} payment webhook event${s.total === 1 ? '' : 's'} from the last ${review.LOOKBACK_DAYS} days need checking `
    + `(${s.lastDay} new in the last 24 hours): ${parts.join(', ')}. Run "npm run webhooks:failed" on the server for details.`;
}

exports.run = async () => {
  const s = await review.summary(db);
  if (!s.total) return 0;
  await notifications.notifyAdmins(db, 'webhook_failures', message(s), { webhookReview: true });
  monitoring.captureMessage(`Payment webhooks need checking: ${s.total} (${s.lastDay} new in 24h)`,
    { area: 'webhook', op: 'daily_summary', level: 'warning', failed_total: s.total, failed_last_day: s.lastDay });
  return s.total;
};
exports.message = message;

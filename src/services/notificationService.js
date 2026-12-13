// Notifications: stored in the DB (shown under the dashboard bell) and emailed by a background job.
// `db` may be a pool or a transaction client, so a notification commits or rolls back together with
// the action that caused it, and no email is ever sent for an action that was rolled back.
// Notification text must never contain login details or anything a user typed.
const MAX_EMAIL_ATTEMPTS = 3;

// The only emails a user can turn off ("Email reminders and updates" in Settings, decision S8).
// Everything else (payments, purchases, withdrawals, cases, security) is always emailed, and every
// notification still appears in the bell.
const OPTIONAL_EMAIL_TYPES = new Set(['access_check', 'confirm_access', 'access_auto_confirmed', 'renewal_received']);

// { email: false }: bell only, because the caller already emailed the right address directly (an
// email change, where the job would otherwise email whichever address is current when it runs).
async function notify(db, userId, type, message, data = {}, { email = true } = {}) {
  await db.query(
    'INSERT INTO notifications(user_id, type, message, data, emailed_at) VALUES ($1,$2,$3,$4,$5)',
    [userId, type, message, data, email ? null : new Date()]);
}

// Admin alerts (grouped access problems, escalated cases, withdrawals awaiting review).
async function notifyAdmins(db, type, message, data = {}) {
  await db.query(
    `INSERT INTO notifications(user_id, type, message, data)
     SELECT id, $1, $2, $3 FROM users WHERE role = 'admin' AND account_status = 'active'`, [type, message, data]);
}

const IS_JOINER_SQL = `(SELECT m.user_id = n.user_id FROM memberships m WHERE m.id::text = n.data->>'membershipId') AS is_joiner`;

// Where a notification leads (same for the bell and the email). Built only from our own ids.
function linkFor(n) {
  const data = n.data || {};
  if (n.role === 'admin') {
    if (data.contactMessageId) return '/admin/messages';
    if (data.payoutAccountId) return '/admin/money';
    if (data.paystackDepositId) return '/admin/money';
    if (data.webhookReview) return '/admin/money';         // daily failed-webhook summary (design/MONITORING.md)
    return data.disputeId ? `/admin/cases/${data.disputeId}` : (data.withdrawalId ? '/admin/money' : '/admin/access');
  }
  if (data.payoutAccountId) return '/home/settings/payout';
  if (n.type === 'security_alert') return '/home/settings/security';
  if (data.disputeId) return `/home/cases/${data.disputeId}`;
  if (data.membershipId) return n.is_joiner ? `/home/subs/${data.membershipId}` : '/home/listings';
  if (data.withdrawalId || data.fundId || data.debtId) return '/home/earnings';
  if (data.refundId) return '/home/transactions';
  if (data.subscriptionId) return '/home/listings';
  return '/home';
}

async function listForUser(db, userId) {
  const [{ rows: items }, { rows: [count] }] = await Promise.all([
    db.query(
      `SELECT n.id, n.type, n.message, n.data, n.read_at, n.created_at, u.role, ${IS_JOINER_SQL}
         FROM notifications n JOIN users u ON u.id = n.user_id
        WHERE n.user_id = $1 ORDER BY n.created_at DESC LIMIT 30`, [userId]),
    db.query('SELECT count(*)::int AS unread FROM notifications WHERE user_id = $1 AND read_at IS NULL', [userId]),
  ]);
  return {
    unread: count.unread,
    items: items.map((n) => ({ id: n.id, type: n.type, message: n.message, readAt: n.read_at, createdAt: n.created_at, link: linkFor(n) })),
  };
}

async function markRead(db, userId, ids) {
  const { rowCount } = ids && ids.length
    ? await db.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id = ANY($2) AND read_at IS NULL', [userId, ids])
    : await db.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [userId]);
  return { marked: rowCount };
}

// Background job: email notifications that have not been emailed yet. Rows are claimed (marked
// emailed) with SKIP LOCKED before sending, so two servers never send the same email; a failed send
// is un-claimed for a retry, and each row gets at most 3 attempts.
async function sendPendingEmails(db, emailService = require('./emailService')) {
  if (!emailService.isConfigured()) return 0;
  const appUrl = String(process.env.APP_URL || '').replace(/\/+$/, '');
  let sent = 0;
  for (let batch = 0; batch < 5; batch += 1) {
    const claimed = await db.withTransaction(async (c) => {
      const { rows } = await c.query(
        `SELECT n.id, n.type, n.message, n.data, u.email, COALESCE(NULLIF(u.first_name,''), split_part(u.full_name,' ',1)) AS name, u.role,
                u.email_reminders_enabled, ${IS_JOINER_SQL}
           FROM notifications n JOIN users u ON u.id = n.user_id
          WHERE n.emailed_at IS NULL AND n.email_attempts < $1 AND n.created_at > now() - interval '3 days'
          ORDER BY n.created_at LIMIT 20 FOR UPDATE OF n SKIP LOCKED`, [MAX_EMAIL_ATTEMPTS]);
      if (rows.length) await c.query('UPDATE notifications SET email_attempts = email_attempts + 1, emailed_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
      return rows;
    });
    if (!claimed.length) break;
    for (const n of claimed) {
      // Optional email and the user turned them off: stays claimed (handled), never sent.
      if (OPTIONAL_EMAIL_TYPES.has(n.type) && n.email_reminders_enabled === false) {
        await db.query("UPDATE notifications SET email_error = 'Not sent: optional emails are off' WHERE id = $1", [n.id]);
        continue;
      }
      const path = linkFor(n);
      try {
        await emailService.sendNotification(n.email, n.name || 'there', n.message, `${appUrl}${path}`);
        await db.query('UPDATE notifications SET email_error = NULL WHERE id = $1', [n.id]);
        sent += 1;
      } catch (e) {
        await db.query('UPDATE notifications SET emailed_at = NULL, email_error = $2 WHERE id = $1', [n.id, String(e.message).slice(0, 300)]);
      }
    }
  }
  return sent;
}

module.exports = { notify, notifyAdmins, listForUser, markRead, sendPendingEmails, OPTIONAL_EMAIL_TYPES };

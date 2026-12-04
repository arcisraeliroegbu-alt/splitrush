// Contact form (design/FOOTER.md §12): messages are stored for admins (/admin/messages) and admins get
// an in-app alert. Nothing is emailed and messages are never shown to other users.
// Spam: a hidden honeypot field plus a signed form token that must be at least a few seconds old;
// both fail silently (the sender sees the normal success message). Rate limiting is on the route.
const crypto = require('crypto');
const db = require('../config/database');
const { AppError } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { notifyAdmins } = require('./notificationService');

const CATEGORIES = {
  general: 'General enquiry',
  subscription_access: 'Subscription access',
  payment: 'Payment issue',
  wallet_funding: 'Wallet funding',
  withdrawal: 'Withdrawal',
  refund: 'Refund request',
  dispute: 'Dispute',
  account_security: 'Account and security',
  other: 'Other',
};
const MIN_FILL_MS = 3000;                   // faster than this is a bot
const MAX_FORM_AGE_MS = 24 * 60 * 60 * 1000;

const sign = (ts) => crypto.createHmac('sha256', String(process.env.JWT_SECRET || ''))
  .update(`splitrush-contact-form:${ts}`).digest('hex').slice(0, 32);

function formToken(now = Date.now()) {
  return `${now}.${sign(now)}`;
}

// true only for a token this server issued, at least MIN_FILL_MS and at most a day ago.
function tokenIsHuman(token, now = Date.now()) {
  const [ts, mac] = String(token || '').split('.');
  if (!/^\d{13}$/.test(ts || '') || !/^[a-f0-9]{32}$/.test(mac || '')) return false;
  const expected = Buffer.from(sign(Number(ts)));
  const got = Buffer.from(mac);
  if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) return false;
  const age = now - Number(ts);
  return age >= MIN_FILL_MS && age <= MAX_FORM_AGE_MS;
}

// What the Contact page needs to render the form.
async function formLocals(req) {
  const requested = typeof req.query.category === 'string' ? req.query.category : '';
  return {
    contactForm: {
      token: formToken(),
      categories: CATEGORIES,
      category: CATEGORIES[requested] ? requested : '',
      name: req.user ? String(req.user.full_name || '') : '',
      email: req.user ? String(req.user.email || '') : '',
    },
  };
}

async function submit({ body, userId, ip }) {
  // Bots: accept quietly, store nothing.
  if (body.website || !tokenIsHuman(body.formToken)) return { ok: true };
  if (!CATEGORIES[body.category]) throw new AppError(422, 'Choose a category', 'CATEGORY_INVALID');
  return db.withTransaction(async (c) => {
    const { rows: [row] } = await c.query(
      `INSERT INTO contact_messages(user_id, full_name, email, category, subject, message, reference, ip_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [userId || null, body.fullName, body.email, body.category, body.subject, body.message, body.reference || null, ip || null]);
    // The alert names only the category (never anything the sender typed).
    await notifyAdmins(c, 'contact_message', `New contact message: ${CATEGORIES[body.category]}.`, { contactMessageId: row.id });
    return { ok: true };
  });
}

async function list({ status } = {}) {
  const { rows } = await db.query(
    `SELECT m.id, m.full_name, m.email, m.category, m.subject, m.message, m.reference, m.status, m.created_at,
            m.handled_at, m.user_id, u.email AS account_email, h.full_name AS handled_by_name
       FROM contact_messages m
       LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN users h ON h.id = m.handled_by
      WHERE ($1::text IS NULL OR m.status = $1)
      ORDER BY (m.status = 'new') DESC, m.created_at DESC
      LIMIT 200`, [status || null]);
  return rows.map((row) => ({ ...row, categoryLabel: CATEGORIES[row.category] || row.category }));
}

async function setStatus(adminId, id, status) {
  if (!['new', 'handled'].includes(status)) throw new AppError(422, 'Unknown status');
  return db.withTransaction(async (c) => {
    const { rows: [row] } = await c.query(
      `UPDATE contact_messages
          SET status=$2,
              handled_by = CASE WHEN $2 = 'handled' THEN $3::uuid ELSE NULL END,
              handled_at = CASE WHEN $2 = 'handled' THEN now() ELSE NULL END
        WHERE id=$1 RETURNING id, status`, [id, status, adminId]);
    if (!row) throw new AppError(404, 'Message not found');
    await audit(c, { userId: adminId, action: `contact_message.${status}`, entityType: 'contact_message', entityId: id });
    return row;
  });
}

module.exports = { CATEGORIES, formToken, tokenIsHuman, formLocals, submit, list, setStatus, MIN_FILL_MS };

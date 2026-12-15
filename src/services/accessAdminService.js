// Admin oversight of access delivery: grouped incidents, overdue seats, messages to sharers and
// manual strikes. Every action is audited. Money effects reuse membership/refund services.
const db = require('../config/database');
const { AppError } = require('../utils/errors');
const trust = require('./trustService');
const memberships = require('./membershipService');
const refunds = require('./refundService');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');

// Agreed: listings paused by grouped reports are resumed by an admin only.
async function resolveIncident(adminId, incidentId, { resumeListing, note }) {
  return db.withTransaction(async (c) => {
    const { rows: [i] } = await c.query('SELECT * FROM access_incidents WHERE id=$1 FOR UPDATE', [incidentId]);
    if (!i || i.status !== 'open') throw new AppError(409, 'This case is not open');
    let resumed = false;
    if (resumeListing) {
      const { rows: [s] } = await c.query(
        `SELECT s.status, s.approval_status, s.paused_reason, s.ownership_type, op.trust_tier, ou.account_status AS owner_status FROM subscriptions s
           LEFT JOIN owner_profiles op ON op.user_id=s.owner_id LEFT JOIN users ou ON ou.id=s.owner_id WHERE s.id=$1 FOR UPDATE OF s`, [i.subscription_id]);
      if (s.status === 'paused' && s.approval_status === 'approved' && s.paused_reason === 'group_report') {
        if (['suspended', 'banned'].includes(s.trust_tier)) throw new AppError(409, 'The sharer is suspended, so the listing cannot be resumed');
        trust.assertOwnerActive(s);
        await c.query(`UPDATE subscriptions SET status='active', paused_reason=NULL, updated_at=now() WHERE id=$1`, [i.subscription_id]);
        resumed = true;
      }
    }
    await c.query(
      `UPDATE access_incidents SET status='resolved', resolved_at=now(), resolved_by=$2, resolution_note=$3, listing_resumed=$4 WHERE id=$1`,
      [i.id, adminId, note, resumed]);
    const { rows: [l] } = await c.query('SELECT owner_id, title FROM subscriptions WHERE id=$1', [i.subscription_id]);
    if (l.owner_id) {
      await notify(c, l.owner_id, 'incident_resolved', resumed
        ? `SplitRush reviewed the reported problems on "${l.title}" and reopened it to new joiners.`
        : `SplitRush closed its review of the reported problems on "${l.title}".`, { subscriptionId: i.subscription_id });
    }
    await audit(c, { userId: adminId, action: 'access_incident.resolve', entityType: 'access_incident', entityId: i.id, details: { resumed, note } });
    return { id: i.id, status: 'resolved', listingResumed: resumed };
  });
}

// Admin cancels an overdue (undelivered after 12h) seat for the joiner: same rule as the joiner's own button.
async function cancelOverdueSeat(adminId, membershipId, note) {
  const refund = await db.withTransaction(async (c) => {
    const { rows: [m] } = await c.query('SELECT * FROM memberships WHERE id=$1 FOR UPDATE', [membershipId]);
    if (!m) throw new AppError(404, 'Membership not found');
    const r = await memberships.cancelUndelivered(c, m, { requestedBy: adminId, adminId });
    await audit(c, { userId: adminId, action: 'membership.admin_cancel_undelivered', entityType: 'membership', entityId: m.id, details: { note } });
    return r;
  });
  if (refund) await refunds.processRefund(refund.id);
  return { id: membershipId, status: 'cancelled_no_delivery' };
}

// Admin message to the sharer about a specific seat (shown in-app and emailed).
async function messageSharer(adminId, membershipId, message) {
  return db.withTransaction(async (c) => {
    const { rows: [m] } = await c.query('SELECT id, sharer_id FROM memberships WHERE id=$1', [membershipId]);
    if (!m || !m.sharer_id) throw new AppError(404, 'This seat has no member sharer');
    await notify(c, m.sharer_id, 'admin_message', `Message from SplitRush: ${message}`, { membershipId: m.id });
    await audit(c, { userId: adminId, action: 'membership.admin_message', entityType: 'membership', entityId: m.id, details: { message } });
    return { sent: true };
  });
}

async function issueStrike(adminId, ownerId, reason, disputeId) {
  return db.withTransaction(async (c) => {
    const { rows: [u] } = await c.query('SELECT 1 FROM owner_profiles WHERE user_id=$1', [ownerId]);
    if (!u) throw new AppError(404, 'Sharer not found');
    const tier = await trust.issueStrike(c, ownerId, disputeId || null, reason);
    await notify(c, ownerId, 'strike', `SplitRush recorded a strike on your account: ${reason}`, {});
    await audit(c, { userId: adminId, action: 'sharer.strike', entityType: 'user', entityId: ownerId, details: { reason, tier } });
    return { tier };
  });
}

module.exports = { resolveIncident, cancelOverdueSeat, messageSharer, issueStrike };

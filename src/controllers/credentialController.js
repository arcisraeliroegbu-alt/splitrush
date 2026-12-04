const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');
const { audit } = require('../utils/audit');
const credentials = require('../services/credentialService');
const { isSecretMethod, serviceAllows } = require('../utils/accessMethods');
const memberships = require('../services/membershipService');
const { notify } = require('../services/notificationService');

exports.set = asyncHandler(async (req, res) => {
  const { rows: [listing] } = await db.query(
    `SELECT s.id,s.owner_id,s.ownership_type,s.status,s.approval_status,s.sharing_method,
            sv.credential_sharing_allowed,sv.invitation_sharing_allowed,sv.invite_link_sharing_allowed,p.sharing_methods
       FROM subscriptions s JOIN services sv ON sv.id=s.service_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
      WHERE s.id=$1`, [req.params.id]);
  if (!listing || (listing.owner_id !== req.user.id && req.user.role !== 'admin')) {
    throw new AppError(404, 'Listing not found');
  }
  // Allowed on paused listings too, so a sharer can fix a changed password while SplitRush reviews.
  if (!['active', 'paused'].includes(listing.status) || listing.approval_status !== 'approved'
      || !isSecretMethod(listing.sharing_method) || !serviceAllows(listing, listing.sharing_method)
      || (listing.sharing_methods && !listing.sharing_methods.includes(listing.sharing_method))) {
    throw new AppError(409, 'Saving access details is not approved for this listing');
  }
  // Only the fields of this listing's method are kept (a login, or an invite link).
  const value = credentials.accessValueFor(listing.sharing_method, req.body);
  const delivered = await db.withTransaction(async (c) => {
    const before = await credentials.store(c, listing.id, value, req.user.id);
    await audit(c, { userId: req.user.id, action: 'subscription.credentials_update', entityType: 'subscription', entityId: listing.id });
    // Seats waiting for login details get access now (their 30 days start now).
    const count = await memberships.deliverCredentialsToWaiting(c, listing.id);
    if (before) {
      // Everyone with access is told the details changed. Never include the details themselves.
      const { rows: members } = await c.query(
        `SELECT id, user_id FROM memberships WHERE subscription_id=$1 AND status IN ('active','disputed') AND delivered_at IS NOT NULL
           AND delivered_at < now() - interval '1 second'`, [listing.id]);
      for (const m of members) {
        await notify(c, m.user_id, 'credentials_updated', `The host updated the ${listing.sharing_method === 'invite_link' ? 'invite link' : 'login details'} for your subscription. Open My subs to see them.`, { membershipId: m.id });
      }
    }
    return count;
  });
  res.json({ id: listing.id, saved: true, deliveredToWaitingSeats: delivered });
});

exports.getForMembership = asyncHandler(async (req, res) => {
  const { rows: [record] } = await db.query(
    `SELECT m.id AS membership_id,m.user_id,m.subscription_id,m.status,m.end_date,
            s.sharing_method,p.status AS payment_status,c.ciphertext,c.nonce,c.auth_tag,c.key_version
       FROM memberships m
       JOIN subscriptions s ON s.id=m.subscription_id
       JOIN payments p ON p.id=m.payment_id
       JOIN subscription_credentials c ON c.subscription_id=s.id
      WHERE m.id=$1 AND m.user_id=$2 AND m.status='active' AND m.end_date>now()
        AND p.status IN ('successful','partially_refunded')
        AND s.approval_status='approved' AND s.sharing_method IN ('credentials','invite_link') AND m.delivered_at IS NOT NULL`,
    [req.params.id, req.user.id]);
  if (!record) throw new AppError(404, 'Active paid credentials were not found');
  const value = credentials.decrypt(record);
  // Key rotation: a record still on an old key is re-encrypted with the current one.
  if (credentials.needsReencryption(record)) await credentials.reencrypt(db, record.subscription_id).catch(() => {});
  await db.query(
    `INSERT INTO credential_access_audit(subscription_id,membership_id,user_id,ip_address,user_agent)
     VALUES ($1,$2,$3,$4,$5)`,
    [record.subscription_id, record.membership_id, req.user.id, req.ip || null, String(req.get('user-agent') || '').slice(0, 500) || null]);
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ method: record.sharing_method, ...value });
});

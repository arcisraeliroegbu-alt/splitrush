// Sharer trust tiers and strikes (spec section 4). Tiers are computed by the backend, never set by users.
const { getSetting } = require('../config/settings');
const { AppError } = require('../utils/errors');

async function computeTier(db, ownerId) {
  const { rows: [p] } = await db.query('SELECT tier_override FROM owner_profiles WHERE user_id = $1', [ownerId]);
  if (p && p.tier_override) return p.tier_override;      // admin override (recorded in audit log)
  const { rows: [s] } = await db.query(
    `SELECT (SELECT count(*) FROM sharer_strikes WHERE owner_id = $1 AND expires_at > now()) AS strikes,
            (SELECT count(*) FROM memberships WHERE sharer_id = $1 AND status = 'closed') AS completed`, [ownerId]);
  if (s.strikes >= 3) return 'banned';
  if (s.strikes === 2) return 'suspended';
  if (s.strikes === 1) return 'restricted';
  return s.completed >= 5 ? 'established' : 'new';
}

// Recomputes, stores, and enforces the consequences of the tier.
async function refreshTier(db, ownerId) {
  const tier = await computeTier(db, ownerId);
  await db.query('UPDATE owner_profiles SET trust_tier = $2, updated_at = now() WHERE user_id = $1', [ownerId, tier]);
  if (tier === 'suspended' || tier === 'banned') {
    await db.query(`UPDATE subscriptions SET status = 'paused' WHERE owner_id = $1 AND status = 'active'`, [ownerId]); // stop new sales
  }
  if (tier === 'banned') await db.query(`UPDATE users SET account_status = 'banned' WHERE id = $1`, [ownerId]);
  return tier;
}

async function issueStrike(db, ownerId, disputeId, reason) {
  await db.query('INSERT INTO sharer_strikes(owner_id, dispute_id, reason) VALUES ($1,$2,$3)', [ownerId, disputeId || null, reason]);
  return refreshTier(db, ownerId);
}

function assertCanSell(tier) {
  if (tier === 'suspended' || tier === 'banned') throw new AppError(403, 'This sharer is not currently allowed to sell', 'SHARER_RESTRICTED');
}

// The seller's ACCOUNT must be active too: an admin suspension doesn't change the trust tier (audit M-4).
// row: a listing joined with its owner's users.account_status AS owner_status.
function assertOwnerActive(row) {
  if (row.ownership_type === 'member' && row.owner_status !== 'active') {
    throw new AppError(409, 'This sharer is not currently able to sell', 'SHARER_UNAVAILABLE');
  }
}

// Only new (and restricted, 1-strike) sharers have an offer limit: new_tier_listing_cap listings at a
// time (agreed: 5, editable on /admin/settings). Established sharers have no limit. Any plan size:
// a listing always sells all of its plan's member seats. New sharers get an extra payout wait only if an admin sets one (new_tier_holdback_days, default 0).
async function getLimits(db, ownerId) {
  const { rows: [p] } = await db.query('SELECT trust_tier FROM owner_profiles WHERE user_id = $1', [ownerId]);
  const limited = !p || ['new', 'restricted'].includes(p.trust_tier);
  const cap = Number(await getSetting('new_tier_listing_cap'));
  return {
    tier: p ? p.trust_tier : 'new',
    listingCap: limited ? (Number.isInteger(cap) && cap >= 1 ? cap : 5) : Infinity,
    holdbackDays: limited && (!p || p.trust_tier === 'new') ? await getSetting('new_tier_holdback_days') : 0,
  };
}

// Listings that use up a slot: live, paused (members may still hold seats) or awaiting review,
// including "changes requested". Rejected, closed and archived listings do not count.
async function openListingCount(db, ownerId) {
  const { rows: [r] } = await db.query(
    `SELECT count(*)::int AS n FROM subscriptions
      WHERE owner_id = $1 AND (status IN ('active','paused') OR (status = 'pending_review' AND approval_status <> 'rejected'))`, [ownerId]);
  return r.n;
}

// Throws when the sharer is at their listing limit. Call inside the create transaction after
// locking the owner_profiles row, so two simultaneous requests can't both pass.
async function assertCanOpenListing(db, ownerId) {
  const limits = await getLimits(db, ownerId);
  if (!Number.isFinite(limits.listingCap)) return limits;
  const open = await openListingCount(db, ownerId);
  if (open >= limits.listingCap) {
    throw new AppError(422, limits.listingCap === 1
      ? 'While you are new, you can run one offer at a time. Close your current offer, or wait until it is finished, to share another.'
      : `While you are new, you can run up to ${limits.listingCap} offers at a time. Close one, or wait until one is finished, to share another.`, 'LISTING_CAP');
  }
  return limits;
}

async function recalculateAll(db) {
  const { rows } = await db.query('SELECT user_id FROM owner_profiles');
  for (const r of rows) await refreshTier(db, r.user_id);
}
module.exports = { computeTier, refreshTier, issueStrike, assertCanSell, assertOwnerActive, getLimits, openListingCount, assertCanOpenListing, recalculateAll };

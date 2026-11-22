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

// New and restricted sharers get a seat cap and an extra payout holdback.
async function getLimits(db, ownerId) {
  const { rows: [p] } = await db.query('SELECT trust_tier FROM owner_profiles WHERE user_id = $1', [ownerId]);
  const limited = !p || ['new', 'restricted'].includes(p.trust_tier);
  return {
    tier: p ? p.trust_tier : 'new',
    seatCap: limited ? await getSetting('new_tier_seat_cap') : Infinity,
    holdbackDays: limited && (!p || p.trust_tier === 'new') ? await getSetting('new_tier_holdback_days') : 0,
  };
}

async function recalculateAll(db) {
  const { rows } = await db.query('SELECT user_id FROM owner_profiles');
  for (const r of rows) await refreshTier(db, r.user_id);
}
module.exports = { computeTier, refreshTier, issueStrike, assertCanSell, getLimits, recalculateAll };

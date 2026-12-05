// Admin-editable settings (table platform_settings) with safe defaults and a 30s cache.
const db = require('./database');

const DEFAULTS = {
  min_listing_price: 150000,     // kobo (₦1,500)
  max_listing_price: 10000000,   // kobo (₦100,000)
  min_payout: 500000,            // kobo (₦5,000)
  max_withdrawal: 50000000,      // kobo (₦500,000) per request (W3)
  daily_withdrawal_limit: 50000000, // kobo (₦500,000) per member per Lagos day (W3)
  withdrawal_review_threshold: 20000000, // kobo (₦200,000): above this an admin approves first (W7)
  dispute_threshold: 1000000,    // kobo (₦10,000) - above this, disputes need full admin review
  new_tier_holdback_days: 7,
  new_tier_listing_cap: 5,       // new/restricted sharers: open listings at a time (any plan size); established: no limit
  audit_sample_rate: 0.1,
  profit_min_bps: 1500,          // sharer profit limits (basis points); clamped to 15%-25% in code
  profit_max_bps: 2500,
  profit_default_bps: 2500,
};
let cache = { at: 0, values: DEFAULTS };

async function loadAll() {
  if (Date.now() - cache.at < 30000) return cache.values;
  const { rows } = await db.query('SELECT key, value FROM platform_settings');
  const values = { ...DEFAULTS };
  rows.forEach((r) => { values[r.key] = r.value; });
  cache = { at: Date.now(), values };
  return values;
}
const getSetting = async (key) => (await loadAll())[key];

async function setSetting(key, value, adminId) {
  if (!(key in DEFAULTS)) throw new Error(`Unknown setting: ${key}`); // whitelist keys
  await db.query(
    `INSERT INTO platform_settings(key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = now()`,
    [key, JSON.stringify(value), adminId]);
  cache.at = 0; // invalidate cache
}
// What admins may change on /admin/settings, and the allowed range of each value (stored units:
// kobo for money, basis points for profit, a 0-1 fraction for the audit rate).
const RULES = {
  new_tier_listing_cap:    { integer: true, min: 1, max: 20 },
  profit_min_bps:          { integer: true, min: 1500, max: 2500 },
  profit_max_bps:          { integer: true, min: 1500, max: 2500 },
  profit_default_bps:      { integer: true, min: 1500, max: 2500 },
  max_listing_price:       { integer: true, min: 10000, max: 100000000 },
  min_listing_price:       { integer: true, min: 100, max: 100000000 },
  min_payout:              { integer: true, min: 10000, max: 10000000 },
  max_withdrawal:          { integer: true, min: 100000, max: 1000000000 },
  daily_withdrawal_limit:  { integer: true, min: 100000, max: 1000000000 },
  withdrawal_review_threshold: { integer: true, min: 0, max: 1000000000 },
  new_tier_holdback_days:  { integer: true, min: 0, max: 60 },
  dispute_threshold:       { integer: true, min: 0, max: 100000000 },
  audit_sample_rate:       { integer: false, min: 0, max: 1 },
};

async function getAll() { return { ...(await loadAll()) }; }

module.exports = { getSetting, setSetting, getAll, DEFAULTS, RULES };

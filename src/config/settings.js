// Admin-editable settings (table platform_settings) with safe defaults and a 30s cache.
const db = require('./database');

const DEFAULTS = {
  min_listing_price: 150000,     // kobo (₦1,500)
  max_listing_price: 10000000,   // kobo (₦100,000)
  min_payout: 500000,            // kobo (₦5,000)
  dispute_threshold: 1000000,    // kobo (₦10,000) - above this, disputes need full admin review
  new_tier_holdback_days: 7,
  new_tier_seat_cap: 3,
  audit_sample_rate: 0.1,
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
module.exports = { getSetting, setSetting, DEFAULTS };

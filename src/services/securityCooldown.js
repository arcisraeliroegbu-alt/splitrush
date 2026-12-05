// Security cooldown (design/WITHDRAWALS.md Part 4B): withdrawals pause for 24h after a password change
// or reset, a completed email change, or a legal-name change (after the first set). Stored on
// users.withdrawals_blocked_until = GREATEST(existing, now() + 24h), set in the SAME transaction as the
// change. walletService.withdraw refuses while it's in the future; a payout account added meanwhile goes
// to review. Phone-number change and withdrawal-PIN reset must call start() too once they exist.
const C = require('../config/constants');
const { lagosDateTime } = require('../utils/dates');

async function start(c, userId) {
  const { rows: [u] } = await c.query(
    `UPDATE users SET withdrawals_blocked_until = GREATEST(COALESCE(withdrawals_blocked_until, now()), now() + make_interval(secs => $2))
      WHERE id=$1 RETURNING withdrawals_blocked_until`, [userId, C.SECURITY_COOLDOWN_MS / 1000]);
  return u.withdrawals_blocked_until;
}

// The sentence every security alert for these events carries.
const pauseText = (until) => `For your protection, withdrawals are paused until ${lagosDateTime(until)}.`;

module.exports = { start, pauseText };

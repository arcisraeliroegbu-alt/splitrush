// Withdrawal PIN (design/WITHDRAWALS.md Part 4A): 4 digits (W11), needed for every withdrawal, separate
// from the password. Stored only as a bcrypt hash (withdrawal_pins); never logged or returned.
//   - Set: needs a "Confirm it's you" grant (pin_set; the Withdraw window's payout_account grant also
//     covers it once). Change: current PIN + new PIN, no cooldown. Reset: a pin_reset grant (password +
//     emailed code, or emailed code for Google-only accounts); clears the lock and starts the 24h
//     cooldown (W12).
//   - 5 wrong PINs in a row lock it (W13); only a reset unlocks it. A correct PIN resets the count.
//   - Every change is audited and sends a security alert (bell + email).
const bcrypt = require('../utils/passwordHash');   // bcrypt on worker threads (audit H4)
const db = require('../config/database');
const C = require('../config/constants');
const reauth = require('./reauthService');
const cooldown = require('./securityCooldown');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');
const { AppError } = require('../utils/errors');

const LEN = C.WITHDRAWAL_PIN_LENGTH;
const MAX = C.WITHDRAWAL_PIN_MAX_ATTEMPTS;
const WEAK = "Choose a PIN that isn't a simple pattern like 1234 or 0000.";

// 4 digits, not all the same, not a run up or down (0123, 9876), not the end of the phone number.
function checkStrength(pin, phone) {
  const p = String(pin || '');
  if (!new RegExp(`^\\d{${LEN}}$`).test(p)) throw new AppError(422, `Your PIN must be ${LEN} digits.`, 'PIN_INVALID');
  const d = [...p].map(Number);
  const step = d[1] - d[0];
  const run = Math.abs(step) <= 1 && d.every((x, i) => i === 0 || x - d[i - 1] === step);
  if (run) throw new AppError(422, WEAK, 'PIN_WEAK');        // step 0 = 0000, +1 = 1234, -1 = 4321
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  if (phoneDigits.length >= LEN && phoneDigits.endsWith(p)) throw new AppError(422, WEAK, 'PIN_WEAK');
  return p;
}

async function state(userId, q = db) {
  const { rows: [row] } = await q.query('SELECT failed_attempts, locked_at FROM withdrawal_pins WHERE user_id=$1', [userId]);
  return { hasPin: Boolean(row), locked: Boolean(row && row.locked_at), attemptsLeft: row ? Math.max(0, MAX - row.failed_attempts) : MAX };
}

async function phoneOf(c, userId) {
  const { rows: [u] } = await c.query('SELECT phone FROM users WHERE id=$1', [userId]);
  return u ? u.phone : null;
}

async function setPin(userId, { pin, confirmPin }, grantToken) {
  if (pin !== confirmPin) throw new AppError(422, "The PINs don't match.", 'PIN_MISMATCH');
  const hash = await bcrypt.hash(String(pin), 12);
  return db.withTransaction(async (c) => {
    checkStrength(pin, await phoneOf(c, userId));
    const { rows: [existing] } = await c.query('SELECT 1 FROM withdrawal_pins WHERE user_id=$1 FOR UPDATE', [userId]);
    if (existing) throw new AppError(409, 'You already have a withdrawal PIN. Change or reset it instead.', 'PIN_EXISTS');
    await reauth.consume(c, userId, 'pin_set', grantToken);
    await c.query('INSERT INTO withdrawal_pins(user_id, pin_hash) VALUES ($1,$2)', [userId, hash]);
    await audit(c, { userId, action: 'withdrawal_pin.set', entityType: 'user', entityId: userId });
    await notify(c, userId, 'security_alert', "A withdrawal PIN was set on your SplitRush account. If this wasn't you, change your password and contact support immediately.");
    return { message: 'Your withdrawal PIN is set.' };
  });
}

// Checks a PIN inside the caller's transaction (the row is locked). Wrong answers count even when the
// caller then fails, because the count is committed by the caller's own error path (see withdrawals):
// it returns { ok:false } instead of throwing so the caller can commit the count.
async function verify(c, userId, pin) {
  const { rows: [row] } = await c.query('SELECT * FROM withdrawal_pins WHERE user_id=$1 FOR UPDATE', [userId]);
  if (!row) return { ok: false, code: 'PIN_NOT_SET' };
  if (row.locked_at) return { ok: false, code: 'PIN_LOCKED' };
  const good = /^\d+$/.test(String(pin || '')) && await bcrypt.compare(String(pin), row.pin_hash);
  if (good) {
    if (row.failed_attempts) await c.query('UPDATE withdrawal_pins SET failed_attempts=0, updated_at=now() WHERE user_id=$1', [userId]);
    return { ok: true };
  }
  const attempts = row.failed_attempts + 1;
  if (attempts >= MAX) {
    await c.query('UPDATE withdrawal_pins SET failed_attempts=$2, locked_at=now(), updated_at=now() WHERE user_id=$1', [userId, attempts]);
    await audit(c, { userId, action: 'withdrawal_pin.locked', entityType: 'user', entityId: userId });
    await notify(c, userId, 'security_alert', "Your withdrawal PIN was locked after several wrong attempts. If this wasn't you, change your password now.");
    return { ok: false, code: 'PIN_LOCKED', attemptsLeft: 0 };
  }
  await c.query('UPDATE withdrawal_pins SET failed_attempts=$2, updated_at=now() WHERE user_id=$1', [userId, attempts]);
  return { ok: false, code: 'PIN_WRONG', attemptsLeft: MAX - attempts };
}

function pinError(result) {
  if (result.code === 'PIN_NOT_SET') return new AppError(409, 'Set a withdrawal PIN first.', 'PIN_NOT_SET');
  if (result.code === 'PIN_LOCKED') return new AppError(423, 'Your withdrawal PIN is locked. Reset it to continue.', 'PIN_LOCKED');
  const n = result.attemptsLeft;
  return new AppError(403, `Incorrect PIN. You have ${n} attempt${n === 1 ? '' : 's'} left.`, 'PIN_WRONG');
}

// Runs verify in its own transaction so a wrong attempt is always counted; throws on failure.
async function check(userId, pin) {
  const result = await db.withTransaction((c) => verify(c, userId, pin));
  if (!result.ok) throw pinError(result);
}

async function changePin(userId, { currentPin, pin, confirmPin }) {
  if (pin !== confirmPin) throw new AppError(422, "The new PINs don't match.", 'PIN_MISMATCH');
  await check(userId, currentPin);                    // a wrong current PIN counts towards the lock
  if (String(pin) === String(currentPin)) throw new AppError(422, 'Your new PIN must be different from your current one.', 'PIN_UNCHANGED');
  const hash = await bcrypt.hash(String(pin), 12);
  return db.withTransaction(async (c) => {
    checkStrength(pin, await phoneOf(c, userId));
    await c.query('UPDATE withdrawal_pins SET pin_hash=$2, failed_attempts=0, updated_at=now() WHERE user_id=$1', [userId, hash]);
    await audit(c, { userId, action: 'withdrawal_pin.changed', entityType: 'user', entityId: userId });
    await notify(c, userId, 'security_alert', "Your SplitRush withdrawal PIN was changed. If this wasn't you, change your password and contact support immediately.");
    return { message: 'Your withdrawal PIN has been changed.' };
  });
}

async function resetPin(userId, { pin, confirmPin }, grantToken) {
  if (pin !== confirmPin) throw new AppError(422, "The PINs don't match.", 'PIN_MISMATCH');
  const hash = await bcrypt.hash(String(pin), 12);
  return db.withTransaction(async (c) => {
    checkStrength(pin, await phoneOf(c, userId));
    await reauth.consume(c, userId, 'pin_reset', grantToken);
    await c.query(
      `INSERT INTO withdrawal_pins(user_id, pin_hash) VALUES ($1,$2)
       ON CONFLICT (user_id) DO UPDATE SET pin_hash=EXCLUDED.pin_hash, failed_attempts=0, locked_at=NULL, set_at=now(), updated_at=now()`,
      [userId, hash]);
    const pausedUntil = await cooldown.start(c, userId);
    await audit(c, { userId, action: 'withdrawal_pin.reset', entityType: 'user', entityId: userId });
    await notify(c, userId, 'security_alert',
      `Your SplitRush withdrawal PIN was reset. ${cooldown.pauseText(pausedUntil)} If this wasn't you, change your password and contact support immediately.`);
    return { message: `Your withdrawal PIN has been reset. ${cooldown.pauseText(pausedUntil)}` };
  });
}

module.exports = { checkStrength, state, setPin, changePin, resetPin, verify, pinError, check };

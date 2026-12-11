// Sign-in throttling (security audit H3), stored in login_throttle (migration 021) so it survives
// restarts and works across servers. Two counters for every password sign-in attempt:
//   - the ACCOUNT (by email, hashed): stops guessing one member's password from many IPs;
//   - the client IP (IPv6 grouped by /64): stops one source trying many accounts (credential stuffing).
// Each attempt is counted BEFORE the password is checked, so firing many requests at once doesn't buy
// extra guesses. After FREE failures, every further one makes the next attempt wait BASE * 2^n seconds,
// at most MAX (a growing delay, never a permanent lock, so an attacker can't shut an owner out for
// long; a password reset clears the account counter). An hour without failures starts over. A
// successful sign-in clears the account counter and takes its own attempt back off the IP counter.
// The refusal is the same whether or not the account exists.
const crypto = require('crypto');
const net = require('net');
const db = require('../config/database');
const { AppError } = require('../utils/errors');

const RULES = {
  account: { free: 5, baseSeconds: 2, maxSeconds: 15 * 60 },
  ip: { free: 50, baseSeconds: 2, maxSeconds: 15 * 60 },
};
const RESET_AFTER_SECONDS = 60 * 60;

const accountKey = (email) => `a:${crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex')}`;

// IPv4 as is (also when written as ::ffff:1.2.3.4); IPv6 by its /64, since one user often has a whole /64.
function ipKey(ip) {
  let value = String(ip || 'unknown');
  if (value.startsWith('::ffff:') && net.isIPv4(value.slice(7))) value = value.slice(7);
  if (net.isIPv6(value)) {
    const [head, tail = ''] = value.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const full = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
    value = `${full.slice(0, 4).map((part) => part.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
  }
  return `i:${value}`;
}

const tooMany = (seconds) => {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const error = new AppError(429,
    `Too many sign-in attempts. Please wait ${seconds < 60 ? 'a minute' : `${minutes} minutes`} and try again, or reset your password.`,
    'LOGIN_THROTTLED');
  error.retryAfter = Math.max(1, Math.ceil(seconds));
  return error;
};

// Counts one attempt on `key`, or throws 429 if the key is still waiting. One statement, so attempts
// fired at the same moment are counted one after another (row lock) and the wait is set by the same one
// that crossed the limit: nobody slips in between.
async function count(key, rule) {
  // In DO UPDATE every expression reads the row as it was, so NEXT is the new count.
  const IDLE = 'login_throttle.last_failed_at < now() - make_interval(secs => $2)';
  const NEXT = `(CASE WHEN ${IDLE} THEN 1 ELSE login_throttle.failures + 1 END)`;
  const { rows: [row] } = await db.query(
    `INSERT INTO login_throttle(key, failures, last_failed_at) VALUES ($1, 1, now())
     ON CONFLICT (key) DO UPDATE SET
       failures = ${NEXT},
       blocked_until = CASE WHEN ${NEXT} > $3
         THEN now() + make_interval(secs => LEAST($5, $4 * power(2, ${NEXT} - $3 - 1)))
         ELSE NULL END,
       last_failed_at = now()
     WHERE login_throttle.blocked_until IS NULL OR login_throttle.blocked_until <= now() OR ${IDLE}
     RETURNING login_throttle.failures`,
    [key, RESET_AFTER_SECONDS, rule.free, rule.baseSeconds, rule.maxSeconds]);
  if (!row) {                                    // still waiting: nothing was counted
    const { rows: [wait] } = await db.query(
      'SELECT GREATEST(1, ceil(extract(epoch FROM blocked_until - now())))::int AS seconds FROM login_throttle WHERE key=$1', [key]);
    throw tooMany(wait ? wait.seconds : 1);
  }
}

// Before checking a password. Throws 429 LOGIN_THROTTLED (with retryAfter) when either counter is waiting.
async function before({ email, ip }) {
  if (Math.random() < 0.01) {                    // occasional cleanup of long-idle rows
    db.query(`DELETE FROM login_throttle WHERE last_failed_at < now() - interval '1 day'
               AND (blocked_until IS NULL OR blocked_until < now())`).catch(() => {});
  }
  await count(ipKey(ip), RULES.ip);              // the IP first: a blocked source doesn't add to any account
  await count(accountKey(email), RULES.account);
}

// After a correct password.
async function succeeded({ email, ip }) {
  await db.query('DELETE FROM login_throttle WHERE key=$1', [accountKey(email)]);
  await db.query('UPDATE login_throttle SET failures = GREATEST(failures - 1, 0) WHERE key=$1', [ipKey(ip)]);
}

// The owner proved control of the email (password reset): their account counter starts over.
async function clearAccount(email, q = db) {
  await q.query('DELETE FROM login_throttle WHERE key=$1', [accountKey(email)]);
}

module.exports = { RULES, RESET_AFTER_SECONDS, before, succeeded, clearAccount, ipKey, accountKey };

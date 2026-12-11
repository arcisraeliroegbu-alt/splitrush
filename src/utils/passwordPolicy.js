// Password rule (design/SETTINGS.md decision S9 + security audit M3), used by signup, password reset and
// Settings: 10–72 characters (bcrypt only reads the first 72 bytes), not easy to guess, and not built from
// the account's own details. Login keeps accepting whatever was set before.
//   Easy to guess (commonProblem): on the common list; fewer than 4 different characters; one short
//   block repeated ("abcabcabca", "passwordpassword"); a keyboard, letter or number run ("1234567890",
//   "qwertyuiop", "1q2w3e4r5t"); or a common word with only digits/symbols around it ("Password2024!",
//   "P@ssw0rd1"), also with the usual letter swaps (@→a, 0→o, 1→i/l, 3→e, $→s).
//   Own details (accountProblem): the email (or the part before @), username, first or last name with only
//   digits/symbols around it, or the phone number.
const { text } = require('./zodText');
const { PASSWORDS, WORDS } = require('./commonPasswords');

const MIN = 10;
const MAX = 72;
const TOO_EASY = 'This password is too easy to guess. Try a longer phrase, like three unrelated words.';

const RUNS = [
  '01234567890123456789', 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz', 'qwertyuiopqwertyuiop',
  'asdfghjklasdfghjkl', 'zxcvbnmzxcvbnm', '1q2w3e4r5t6y7u8i9o0p', 'q1w2e3r4t5y6u7i8o9p0', '1qaz2wsx3edc4rfv5tgb6yhn',
  'qazwsxedcrfvtgbyhnujmikolp', 'qweasdzxcrtyfghvbnuiojklm', '147258369147258369', '159753159753',
];
const RUN_SET = [...RUNS, ...RUNS.map((r) => [...r].reverse().join(''))];

const LEET = { '@': 'a', 4: 'a', 0: 'o', 1: 'i', '!': 'i', 3: 'e', $: 's', 5: 's', 7: 't', 8: 'b', 9: 'g' };
const deLeet = (value) => [...value].map((ch) => LEET[ch] || ch).join('');
// The word in the middle: digits and symbols cut off both ends ("P@ssw0rd123!" -> "p@ssw0rd").
const core = (value) => value.toLowerCase().replace(/^[^a-z@$]+|[^a-z@$]+$/g, '');
// The same without letter swaps: everything but letters cut off both ends ("Obi@1234" -> "obi").
const plainCore = (value) => value.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
const smallestPeriod = (value) => {
  for (let size = 1; size <= value.length / 2; size += 1) {
    if (value.length % size === 0 && value.slice(0, size).repeat(value.length / size) === value) return size;
  }
  return value.length;
};

// Returns a message when the password is easy to guess, otherwise null.
function commonProblem(password) {
  const value = String(password || '');
  const lower = value.toLowerCase();
  const compact = lower.replace(/[^a-z0-9]/g, '');
  if (PASSWORDS.has(lower) || PASSWORDS.has(compact)) return TOO_EASY;
  if (new Set(lower).size < 4) return TOO_EASY;
  if (smallestPeriod(lower) <= lower.length / 2) return TOO_EASY;
  if (compact.length >= 6 && RUN_SET.some((run) => run.includes(compact))) return TOO_EASY;
  const word = core(value);
  for (const candidate of [word, deLeet(word), word.replace(/[^a-z]/g, ''), deLeet(word).replace(/[^a-z]/g, ''), plainCore(value)]) {
    if (candidate && (WORDS.has(candidate) || (smallestPeriod(candidate) < candidate.length && WORDS.has(candidate.slice(0, smallestPeriod(candidate)))))) {
      return TOO_EASY;
    }
  }
  return null;
}

// zod field for a NEW password.
const newPassword = () => text('Enter a password', 'Enter a valid password')
  .min(MIN, `Password must be at least ${MIN} characters`)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= MAX, `Password must be ${MAX} characters or fewer`)
  .refine((value) => !commonProblem(value), TOO_EASY);

// The account-specific part of the rule. Returns an error message, or null when the password is fine.
// Accepts the request's names (firstName) or the database's (first_name).
function accountProblem(password, account = {}) {
  const value = String(password || '').trim().toLowerCase();
  const email = String(account.email || '').trim().toLowerCase();
  const username = String(account.username || '').trim().toLowerCase();
  if (email && value === email) return "Your password can't be your email address";
  if (username && value === username) return "Your password can't be your username";
  const words = [deLeet(core(value)).replace(/[^a-z]/g, ''), plainCore(value).replace(/[^a-z]/g, '')];
  const first = String(account.firstName || account.first_name || '').toLowerCase().replace(/[^a-z]/g, '');
  const last = String(account.lastName || account.last_name || '').toLowerCase().replace(/[^a-z]/g, '');
  const local = email.split('@')[0].replace(/[^a-z]/g, '');
  const own = [local, username.replace(/[^a-z]/g, ''), first, last, first + last, last + first].filter((part) => part.length >= 3);
  if (words.some((word) => word && own.includes(word))) return "Your password can't be built from your name, username or email address";
  const phoneDigits = String(account.phone || '').replace(/\D/g, '').slice(-10);
  if (phoneDigits.length === 10 && value.replace(/\D/g, '').includes(phoneDigits)) return "Your password can't contain your phone number";
  return null;
}

module.exports = { MIN, MAX, TOO_EASY, newPassword, accountProblem, commonProblem };

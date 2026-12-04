// Password rule (design/SETTINGS.md decision S9), used by signup, password reset and Settings:
// 10–72 characters (bcrypt only reads the first 72 bytes), and not the account's email or username.
const { z } = require('zod');

const MIN = 10;
const MAX = 72;

// zod field for a NEW password (login keeps accepting whatever was set before).
const newPassword = () => z.string({ required_error: 'Enter a password', invalid_type_error: 'Enter a valid password' })
  .min(MIN, `Password must be at least ${MIN} characters`)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= MAX, `Password must be ${MAX} characters or fewer`);

// The account-specific part of the rule. Returns an error message, or null when the password is fine.
function accountProblem(password, { email, username } = {}) {
  const value = String(password || '').trim().toLowerCase();
  if (email && value === String(email).trim().toLowerCase()) return "Your password can't be your email address";
  if (username && value === String(username).trim().toLowerCase()) return "Your password can't be your username";
  return null;
}

module.exports = { MIN, MAX, newPassword, accountProblem };

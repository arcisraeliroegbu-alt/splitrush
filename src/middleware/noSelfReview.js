// Admins never act on records they are a party to (agreed rule): their own account, their own
// listings, cases where they are the joiner or sharer, refunds of their payments or earnings, their
// own earnings and withdrawals. Another admin must do it. Every lookup below returns the user ids
// involved in the record named by req.params.id; the request is refused if the acting admin is one.
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');

const PARTIES = {
  account: { label: 'your own account', sql: 'SELECT id AS a FROM users WHERE id = $1' },
  listing: { label: 'your own listing', sql: 'SELECT owner_id AS a FROM subscriptions WHERE id = $1' },
  dispute: { label: 'a case you are part of', sql: 'SELECT joiner_id AS a, sharer_id AS b FROM disputes WHERE id = $1' },
  refund: {
    label: 'a refund of your own payment or earning',
    sql: `SELECT p.user_id AS a, s.owner_id AS b FROM refunds r JOIN payments p ON p.id = r.payment_id
            JOIN subscriptions s ON s.id = p.subscription_id WHERE r.id = $1`,
  },
  incident: {
    label: 'a problem on your own listing',
    sql: 'SELECT s.owner_id AS a FROM access_incidents i JOIN subscriptions s ON s.id = i.subscription_id WHERE i.id = $1',
  },
  membership: { label: 'a seat you hold or share', sql: 'SELECT user_id AS a, sharer_id AS b FROM memberships WHERE id = $1' },
  fund: {
    label: 'your own earnings or payment',
    sql: 'SELECT f.owner_id AS a, p.user_id AS b FROM protected_funds f JOIN payments p ON p.id = f.payment_id WHERE f.id = $1',
  },
  withdrawal: { label: 'your own withdrawal', sql: 'SELECT user_id AS a FROM wallet_withdrawals WHERE id = $1' },
  payment: { label: 'your own payment', sql: 'SELECT user_id AS a FROM payments WHERE id = $1' },
  deposit: { label: 'your own wallet deposit', sql: 'SELECT user_id AS a FROM wallet_funding_attempts WHERE id = $1' },
  paystack_deposit: { label: 'your own wallet deposit', sql: 'SELECT user_id AS a FROM paystack_deposits WHERE id = $1' },
  contact_message: { label: 'your own contact message', sql: 'SELECT user_id AS a FROM contact_messages WHERE id = $1' },
  payout_account: { label: 'your own payout account', sql: 'SELECT user_id AS a FROM withdrawal_accounts WHERE id = $1' },
};

module.exports = (kind) => {
  const rule = PARTIES[kind];
  if (!rule) throw new Error(`noSelfReview: unknown record type ${kind}`);
  return asyncHandler(async (req, res, next) => {
    const { rows: [row] } = await db.query(rule.sql, [req.params.id]);
    // A missing record is left to the handler (it answers 404 as before).
    if (row && Object.values(row).includes(req.user.id)) {
      throw new AppError(403, `You can't act on ${rule.label}. Another admin must do this.`, 'SELF_REVIEW');
    }
    next();
  });
};

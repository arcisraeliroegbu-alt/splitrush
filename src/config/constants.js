// Business-rule constants from the v2 specification. Durations are in milliseconds.
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
module.exports = {
  CURRENCY: 'NGN',
  COMMISSION_BPS: 1000,                 // 10% expressed in basis points (avoids float maths)
  MEMBERSHIP_HOURS: 720,                // 30 days x 24h; the refund formula denominator
  MEMBERSHIP_MS: 720 * HOUR,
  CHECKOUT_HOLD_MS: 15 * MIN,           // seat held while the joiner pays
  APPROVAL_HOLD_MS: 12 * HOUR,          // sharer's deadline to approve/reject
  PAYMENT_HOLD_MS: 30 * MIN,            // time to pay after the sharer approves
  UNCERTAIN_HOLD_MAX_MS: 60 * MIN,      // hard cap on holds while payment status is uncertain
  BANK_TRANSFER_GRACE_MS: 30 * MIN,     // extra seat hold after a transfer account expires, for late webhooks
  INVITATION_DEADLINE_MS: 12 * HOUR,    // sharer must deliver access (send the invite) within this time
  AUTO_CONFIRM_MS: 72 * HOUR,           // silence this long after delivery counts as working access
  FIX_WINDOW_MS: 24 * HOUR,             // sharer has this long to fix a reported problem
  GROUP_REPORT_WINDOW_MS: 24 * HOUR,    // reports from 2+ members inside this window form a grouped case
  GROUP_REPORT_THRESHOLD: 2,
  FINAL_WINDOW_MS: 48 * HOUR,           // dispute window after expiry
  SHARER_RESPONSE_MS: 48 * HOUR,
  APPEAL_WINDOW_MS: 72 * HOUR,
  // Automatic refunds (security audit H-1): time without access counts from at most this long before the
  // problem was reported; "it never worked" counts from delivery only if reported within the second window.
  // An earlier start the joiner claims is kept for an admin to decide, never refunded automatically.
  REFUND_LOOKBACK_MS: 24 * HOUR,
  NEVER_WORKED_REPORT_MS: 72 * HOUR,
  DE_MINIMIS_HOURS: 12,                 // restored interruptions totalling <= this are not refunded
  MAX_PENDING_REQUESTS: 3,
  MAX_OPEN_CHECKOUTS: 2,                // unpaid provider checkouts (each holds a seat) per member at a time
  // Payout accounts (design/WITHDRAWALS.md v2.0, M6): EVERY new account (first or replacement) can be
  // used this long after it was ADDED (approval doesn't restart the clock). A replacement waits while the
  // current account keeps working, then takes over (switch-over).
  NEW_ACCOUNT_WAIT_MS: 24 * HOUR,
  // Part 4B: withdrawals pause this long after a password change/reset, completed email change or
  // legal-name change and withdrawal PIN reset (users.withdrawals_blocked_until). Phone change should
  // start it too once it exists (not built).
  SECURITY_COOLDOWN_MS: 24 * HOUR,
  // Part 4C "Confirm it's you": email codes and confirmation grants both last 10 minutes.
  REAUTH_CODE_MS: 10 * MIN,
  REAUTH_GRANT_MS: 10 * MIN,
  REAUTH_CODE_GAP_MS: 60 * 1000,            // at least this long between emailed codes ("Resend")
  WITHDRAWAL_PIN_LENGTH: 4,                // W11
  WITHDRAWAL_PIN_MAX_ATTEMPTS: 5,          // W13
  // Version of the Terms/Privacy text accepted at signup. Bump it whenever that text changes in a way
  // users must accept again. 2026-12-04 added the Paystack wallet account (consent is in the Terms):
  // a Paystack account is only requested for users who accepted this version or later.
  TERMS_VERSION: '2026-12-15',
  HOUR, MIN,
  // Seats are "taken" by memberships in these states...
  LIVE_MEMBERSHIP: ['pending_invitation', 'active', 'disputed'],
  // ...and by reservations in these states.
  LIVE_RESERVATION: ['active', 'pending_payment_hold'],
  OPEN_DISPUTE: ['opened', 'awaiting_sharer', 'under_review', 'awaiting_evidence', 'appealed'],
  ACCOUNTS: {                           // ledger accounts: value moves FROM debit_account TO credit_account
    PROVIDER_CLEARING: 'provider_clearing',
    HELD: 'held_customer_funds',
    SHARER_PAYABLE: 'sharer_payable',
    PLATFORM_REVENUE: 'platform_revenue',
    REFUNDS_PAYABLE: 'refunds_payable',
    PAYOUTS_CLEARING: 'payouts_clearing',
    PAYOUTS_RESERVED: 'payouts_reserved',   // withdrawal requested ("Frozen"), not yet paid
  },
};

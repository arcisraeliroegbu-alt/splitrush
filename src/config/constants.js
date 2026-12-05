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
  DE_MINIMIS_HOURS: 12,                 // restored interruptions totalling <= this are not refunded
  MAX_PENDING_REQUESTS: 3,
  // Payout accounts (design/WITHDRAWALS.md Part 4D): a first account has no hold; a changed account
  // can receive withdrawals 48h after it was ADDED (approval doesn't restart the clock).
  PAYOUT_CHANGE_HOLD_MS: 48 * HOUR,
  // Part 4B: withdrawals pause this long after a password change/reset, completed email change or
  // legal-name change (users.withdrawals_blocked_until). Phone change and PIN reset should start it too
  // once they exist (neither is built yet).
  SECURITY_COOLDOWN_MS: 24 * HOUR,
  // Part 4C "Confirm it's you": email codes and confirmation grants both last 10 minutes.
  REAUTH_CODE_MS: 10 * MIN,
  REAUTH_GRANT_MS: 10 * MIN,
  // Paystack NGN transfer fee (kobo), charged to the Paystack balance ON TOP of the amount sent
  // (design/PAYSTACK_REFERENCE.md §2, §9). W2: the member pays it, so it is deducted from what they
  // withdraw. Pricing can change: confirm in the Paystack dashboard before changing these.
  PAYSTACK_TRANSFER_FEES: {
    bands: [{ upTo: 500000, fee: 1000 }, { upTo: 5000000, fee: 2500 }, { upTo: Infinity, fee: 5000 }],
    stampDutyFrom: 1000000,     // ₦10,000 and above
    stampDuty: 5000,            // ₦50
    minTransfer: 5000,          // Paystack's own minimum (₦50)
  },
  WITHDRAWAL_PIN_LENGTH: 4,                // W11
  WITHDRAWAL_PIN_MAX_ATTEMPTS: 5,          // W13
  WITHDRAWAL_RETRY_LOW_BALANCE_MS: 30 * MIN,   // W5-A: retry a send refused for low Paystack balance
  WITHDRAWAL_RETRY_UNCERTAIN_MS: 5 * MIN,
  WITHDRAWAL_RECONCILE_AFTER_MS: 5 * MIN,  // W9: check pending/processing withdrawals older than this
  WITHDRAWAL_ALERT_AFTER_MS: 2 * HOUR,     // still processing -> tell admins
  WITHDRAWAL_STUCK_MS: 24 * HOUR,
  WITHDRAWAL_ALERT_EVERY_MS: 6 * HOUR,
  // Version of the Terms/Privacy text accepted at signup. Bump it whenever that text changes in a way
  // users must accept again. 2026-12-04 added the Paystack wallet account (consent is in the Terms):
  // a Paystack account is only requested for users who accepted this version or later.
  TERMS_VERSION: '2026-12-04',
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
    PAYOUTS_RESERVED: 'payouts_reserved',   // withdrawal requested, not yet sent
    PAYOUT_FEES: 'payout_fees',             // Paystack transfer fee paid out of the member's withdrawal
  },
};

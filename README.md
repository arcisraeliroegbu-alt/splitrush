# Subscription-Sharing Platform: Backend (v2 spec)

Node.js + Express + PostgreSQL + Flutterwave. Money is stored in integer kobo.

claude mcp add --transport http github-pat https://api.githubcopilot.com/mcp/ --header "Authorization: Bearer <YOUR_GITHUB_PAT>"

## Run
1. `npm install`
2. Copy `.env.example` to `.env` and fill in the values.
3. Create the database, then `npm run db:init` (applies `db/schema.sql`). For an existing
   database, apply each missing migration from `db/migrations/003_auth_extensions.sql`
   through `db/migrations/009_payout_subaccount_funding.sql` in numeric order with `psql`.
4. Create the first admin by hand (register, then `UPDATE users SET role='admin' WHERE email='...'`).
5. In the Flutterwave dashboard set the webhook URL to `https://YOUR_DOMAIN/api/webhooks/flutterwave`
   and the "secret hash" to the same value as `FLW_SECRET_HASH`. Use V3 webhooks. If dedicated accounts
   are enabled, also switch on the "payout subaccounts wallet funding hook".
6. `npm start`

## Client rules
- Send the `csrf_token` cookie value in an `X-CSRF-Token` header on every POST/PATCH.
- Send an `Idempotency-Key` header (any unique string) on join, payment, renew, cancel-no-delivery and payout requests.

## Before real money
- Payouts stay disabled (`PAYOUTS_ENABLED=false`) until funds custody is confirmed (spec sections 12 and 16).
- No service can be listed until an admin records a terms review (`POST /api/admin/services/:id/review`).
- Verify Flutterwave endpoints marked "confirm" in `src/config/flutterwave.js` (refund status lookup, transfers).

## Known simplifications
- Evidence uploads store only an `attachment_reference`; add a private file store with malware scanning.
- In-app notifications are stored in the `notifications` table (`notificationService.js`). Verification,
  password-reset and welcome emails use Resend; configure `RESEND_API_KEY`, `EMAIL_FROM`,
  `RESEND_TEST_RECIPIENT`, and `APP_URL`. While using `onboarding@resend.dev`, delivery is restricted
  to the configured test recipient. Replace `EMAIL_FROM` with a sender on your verified domain when ready.
- No BVN/NIN is collected. Dedicated wallet accounts come from Flutterwave Payout Subaccounts
  (`FLW_PAYOUT_SUBACCOUNTS_ENABLED`); Flutterwave may still apply its own merchant/KYC requirements.
- Google sign-in uses Passport and requires `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and
  `GOOGLE_CALLBACK_URL`. Register the exact callback URI (for local development,
  `http://localhost:3000/api/auth/google/callback`) in Google Cloud Console.
- `protected_funds` doubles as the per-payment sharer earnings record (no separate `owner_earnings` table).
- Wallet funding and bank-transfer checkout use Flutterwave dynamic virtual accounts; only provider-verified
  payments change balances. A matching late or post-cancellation deposit is credited; a mismatched or
  over-limit one is held for manual review. A late checkout payment gets the seat if one is free,
  otherwise it is returned to the payer's wallet.
- Wallet checkout (`WALLET_CHECKOUT_ENABLED`, on by default) spends the internal ledger balance, which is
  always in the merchant balance. Dedicated-account deposits sit in the customer's Payout Subaccount and
  become spendable only after a verified sweep to the merchant ID (`FLW_PAYOUT_SPENDING_ENABLED` +
  `FLW_MERCHANT_ID`); until then they show as "settling".
- Appeals can add to a refund but cannot reverse one already sent to Flutterwave.
- Run `npm test`. `test/payments-integration.test.js` creates and drops a throwaway database on the
  PostgreSQL server in `DATABASE_URL` (or `TEST_DATABASE_ADMIN_URL`) and simulates Flutterwave; it skips
  itself when no server is reachable. The 33 scenarios
  in spec section 26 remain the broader manual test plan.

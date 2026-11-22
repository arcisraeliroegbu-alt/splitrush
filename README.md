# Subscription-Sharing Platform: Backend (v2 spec)

Node.js + Express + PostgreSQL + Flutterwave. Money is stored in integer kobo.

## Run
1. `npm install`
2. Copy `.env.example` to `.env` and fill in the values.
3. Create the database, then `npm run db:init` (applies `db/schema.sql`).
4. Create the first admin by hand (register, then `UPDATE users SET role='admin' WHERE email='...'`).
5. In the Flutterwave dashboard set the webhook URL to `https://YOUR_DOMAIN/api/webhooks/flutterwave`
   and the "secret hash" to the same value as `FLW_SECRET_HASH`.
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
- Email/SMS delivery is a stub: notifications are stored in the `notifications` table (`notificationService.js`).
- `protected_funds` doubles as the per-payment sharer earnings record (no separate `owner_earnings` table).
- Wallet funding, wallet seat payments, dynamic bank transfers and withdrawals are implemented; wallet refunds require separate provider reconciliation review.
- Appeals can add to a refund but cannot reverse one already sent to Flutterwave.
- No automated tests yet; use the 33 scenarios in spec section 26 as the test plan.

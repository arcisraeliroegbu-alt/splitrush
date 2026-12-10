# SplitRush — Sharer Withdrawals Specification (Paystack Transfers)

| Field | Value |
|---|---|
| Project | SplitRush |
| Document | `WITHDRAWALS.md` |
| Location | `design/WITHDRAWALS.md` |
| Version | 1.3 |
| Feature | Sharer withdrawals of available earnings via Paystack Transfers, with in-window bank setup and withdrawal PIN |
| Status | MVP implementation specification |
| Design source | `design/DESIGN.md` |
| Related specs | `design/SETTINGS.md` (already implemented — its payout-account backend is reused, never duplicated), `design/FOOTER.md` (support and policy routes) |
| Source of truth for | Withdrawal PIN (Part 4A), security cooldowns (Part 4B), "Confirm it's you" re-authentication (Part 4C) and legal name, name matching and payout-account review (Part 4D). The Settings page implements this backend; this spec reuses it. |
| Stack | Node.js, Express, EJS, HTML, CSS, vanilla JavaScript, PostgreSQL |
| Currency / market | NGN / Nigeria |

### Official Paystack documentation to read first

1. https://paystack.com/docs/v2/disbursements/get-started
2. https://paystack.com/docs/v2/disbursements/transfers/verify-account
3. https://paystack.com/docs/v2/disbursements/transfers/recipients
4. https://paystack.com/docs/v2/disbursements/transfers/single-transfers
5. https://paystack.com/docs/v2/disbursements/transfers/how-transfers-work
6. https://paystack.com/docs/v2/disbursements/transfers/transfer-approval
7. https://paystack.com/docs/v2/developer-tools/integration/webhooks

Where this spec and the official docs differ on API details (endpoint parameters, header names, signature method), **the official docs win** — report the difference in Stage 2.

---

## How to read this document

- **Part 0** — decisions the owner makes first. The agent must not guess these.
- **Part 1** — Paystack account prerequisites. Without these, withdrawals will fail in live mode no matter how good the code is.
- **Parts 2–3** — rules and inspection.
- **Parts 4–9** — the withdrawal flow: request, transfer, webhooks, reconciliation, statuses.
- **Parts 10–13** — UI, database, security, notifications.
- **Parts 14–16** — testing, acceptance and stages with mandatory **STOP points**.

### Placeholder convention

- `{{LIKE_THIS}}` = value confirmed in Part 0. Never invent it.
- **[DECISION Wx]** = use the owner's chosen option.
- **[VERIFY]** = check against code or official docs before relying on it.
- If a decision is unresolved, do not ship the dependent behaviour; report it.

---

## PART 0 — DECISIONS REQUIRED BEFORE IMPLEMENTATION

| ID | Decision | Options / recommended default | Owner's answer |
|---|---|---|---|
| W1 | **How the Paystack balance is funded** | **A)** Manual payouts ("Settled to Balance") enabled via Paystack support, so collections stay in the Paystack balance. **B)** Collections settle to bank; owner tops up the Paystack balance manually. **C)** Both. Recommended: A. | |
| W2 | **Who pays the Paystack transfer fee** (₦10 / ₦25 / ₦50 by band, plus ₦50 stamp duty on transfers of ₦10,000 and above — confirm current pricing) | **A)** Sharer: fee deducted, Sharer receives amount minus fee. **B)** SplitRush absorbs it. Recommended: A, clearly shown before confirmation. | |
| W3 | **Withdrawal limits** | Minimum `{{MIN_WITHDRAWAL_NGN}}` (recommended ₦1,000; Paystack's own minimum is ₦50). Maximum per request `{{MAX_WITHDRAWAL_NGN}}`. Daily maximum per Sharer `{{DAILY_WITHDRAWAL_LIMIT_NGN}}`. | |
| W4 | **Transfer approval method** | OTP must be **off** for automated withdrawals. **Recommended:** add a server approval URL (Part 6) as a second check. **A)** Approval URL on. **B)** Off for MVP. | |
| W5 | **When the Paystack balance is too low** | **A)** Keep the Sharer's funds reserved, keep status `pending`, alert the owner, retry later with the **same reference**. **B)** Mark `rejected`, release funds to available balance, tell the Sharer to try later. Recommended: A. | |
| W6 | **One in-flight withdrawal per Sharer** | **A)** Only one `pending`/`processing` withdrawal at a time (enforced by DB index). **B)** Multiple allowed. Recommended: A. | |
| W7 | **Large-withdrawal manual review** | Withdrawals above `{{MANUAL_REVIEW_THRESHOLD_NGN}}` (recommended ₦200,000) wait for admin approval before the transfer is sent (Part 5.7). | |
| W8 | **Owner alert channel** | Email address `{{OPS_ALERT_EMAIL}}` for low balance, stuck transfers, OTP misconfiguration and reversals. | |
| W9 | **Reconciliation frequency** | Recommended: every 10 minutes for `pending`/`processing` withdrawals older than 5 minutes. | |
| W10 | **Webhook signature method** | Use the method the official webhooks doc currently recommends (webhook signing secret). If the existing DVA webhook uses the older `x-paystack-signature` HMAC SHA512 method, report it and decide whether to migrate both together. | |
| W11 | **Withdrawal PIN length** | **A)** 4 digits (familiar to Nigerian users). **B)** 6 digits (stronger). Recommended: 4, protected by lockout (W13). | |
| W12 | **Security cooldown** — no withdrawals for a period after a password, email or phone change, or a PIN reset | Recommended: `{{SECURITY_COOLDOWN_HOURS}}` = 24 hours. (Payout account changes keep their own 48-hour hold from SETTINGS.md.) | |
| W13 | **PIN lockout** | Recommended: 5 wrong attempts → PIN locked; the user must reset it (password + email code), which starts the W12 cooldown. | |
| W14 | **Legal name editing** | **A)** User can correct their legal name only until they have a verified payout account; after that, changes are support-only. **B)** Support-only from signup. Recommended: A. Every change triggers the W12 cooldown. | |
| W15 | **Payout review time shown to users** | e.g. "within 1 business day". Show only a time you can actually meet. | `{{PAYOUT_REVIEW_TIME_TEXT}}` |

---

## PART 1 — PAYSTACK ACCOUNT PREREQUISITES

These are dashboard and account settings, not code. The agent lists them in the final report; the owner completes them.

### 1.1 Funds must be in the Paystack balance

Transfers are paid from the **Paystack balance**. By default, Nigerian collections are settled to the business's bank account (next business day), **not** kept in the Paystack balance. If nothing changes, every live withdrawal will fail for insufficient balance.

Required: [DECISION W1]
- Request **Manual payouts** from Paystack support (Nigeria requires a Manual Payout Account with Paystack's banking partner, then the payout schedule shows "Settled to Balance"), and/or
- Top up the Paystack balance before withdrawals are processed.

The code must still assume the balance can be insufficient at any moment (Part 5.5).

### 1.2 Transfer OTP must be off

If "Confirm transfers before sending" (OTP) is on, every API transfer stops at status `otp` and waits for a code no one will enter. Turn it off in the Paystack dashboard (Developers → Transfer approvals, or Settings → Preferences on older dashboards). [VERIFY location]

### 1.3 Approval URL (recommended) [DECISION W4]

Configure the approval URL from Part 6 in the dashboard so Paystack asks SplitRush to confirm each transfer before processing.

### 1.4 One webhook URL

Paystack sends all events for a mode (test or live) to **one webhook URL**. Transfer events must be handled by the **same endpoint** that already handles DVA `charge.success`. Do not create a second webhook route.

### 1.5 Other account requirements

- Transfers are only available to **Registered** Paystack businesses.
- Enable 2FA on the Paystack dashboard.
- Consider IP whitelisting for live API keys once the server IP is stable.

---

## PART 2 — RULES

1. Keep the existing stack (Node.js, Express, EJS, PostgreSQL, HTML/CSS/vanilla JS). No React or other frameworks.
2. Reuse existing Paystack helpers, webhook route, wallet tables, ledger and status conventions. No duplicate payment service, webhook route or wallet system.
3. **The payout-account backend already exists from the Settings implementation** (bank list, resolve, name check, password confirmation, transfer recipient, `recipient_code`, 48-hour change hold, audit log). The Withdraw window (Part 4) provides its own **screens** for adding or changing a bank account, but those screens call the **same backend services/endpoints**. Never create a second payout-account implementation. If the existing services are not reusable as-is (e.g. logic lives inside a Settings controller), propose a minimal refactor into a shared service in Stage 3.
3a. **Withdrawal PIN and security cooldowns (Parts 4A and 4B) are implemented once**, in the shared backend used by both Settings and the Withdraw window. If the Settings update has already built them, reuse them; if not, report it in Stage 2.
4. Do not change the 30-day pending earnings release logic or dispute logic. Only **available** earnings can be withdrawn.
5. All Paystack calls are server-side with `process.env.PAYSTACK_SECRET_KEY`. Never call Paystack from the browser.
6. Never put secrets in templates, client JS, logs, docs or committed files. The repository is public.
7. Money is stored and calculated in **kobo as integers** (`BIGINT` in PostgreSQL; integers in JS). No floats, no `NUMERIC` arithmetic in JavaScript.
8. A withdrawal is only `successful` after a verified `transfer.success` webhook or a server-side Verify Transfer call returning `success`. An HTTP 200 from Initiate Transfer is never proof of success.
9. If the code and this spec conflict, report it and wait.

---

## PART 3 — MANDATORY INSPECTION (Stage 1, no file changes)

Inspect and report:

1. Sharer wallet model: tables, columns, how **available** and **pending** balances are stored (balance columns vs ledger), units (kobo or naira), existing transaction/ledger entries.
2. The earnings-release job (pending → available): where it runs and what it writes. Do not modify it.
3. Existing withdrawal code (if any): routes, tables, statuses.
4. Existing Paystack code: client/helper, DVA creation, **webhook route** (path, raw-body handling, signature method, idempotency, event storage), any `/bank`, `/bank/resolve`, `/transferrecipient`, `/transfer`, `/balance` usage.
5. Payout account storage and whether `design/SETTINGS.md` Part 5 is implemented (`recipient_code`, status, `withdrawals_enabled_at`).
6. Transaction and locking patterns already used (e.g. `BEGIN`/`COMMIT` with `pg` client, `SELECT … FOR UPDATE`).
7. Background job / scheduler infrastructure (e.g. node-cron) for reconciliation.
8. Email and in-app notification system.
9. Audit-log infrastructure.
10. CSRF, rate limiting, auth middleware.
11. `design/DESIGN.md` and existing wallet UI components.

---

## PART 4 — THE WITHDRAW WINDOW (USER FLOW)

The Sharer clicks **Withdraw** on their earnings balance. A window (modal on desktop, full-screen sheet on mobile) opens and walks them through only the steps they still need.

### 4.1 First withdrawal (no bank account, no PIN yet)

| Step | Screen | What happens |
|---|---|---|
| 1 | **Where should we send your money?** | Choose bank (searchable list from the server) and enter 10-digit account number. |
| 2 | **Confirm account name** | Server resolves the name with the bank and shows it, e.g. "JOHN DOE". The user cannot type or edit it. |
| 3 | **Name check result** | Bank-resolved name is compared with the user's **legal name** (Part 4D), never the display name. Match → continue. No match (or another review flag) → account saved as `pending_review`; window shows the mismatch message from §4D.4 and ends here. |
| 4 | **Confirm it's you** | Email/password users enter their SplitRush password. Google-only users enter a 6-digit code emailed to them (Part 4C). Server then creates the Paystack transfer recipient and saves the account (existing Settings backend). |
| 5 | **Create your withdrawal PIN** | Enter PIN twice (Part 4A). |
| 6 | **How much?** | Shows available balance; user enters amount. |
| 7 | **Review** | Amount, fee, amount received, bank, masked number, account name. |
| 8 | **Enter PIN to confirm** | Server verifies PIN, reserves funds, sends transfer. |
| 9 | **Done** | "Your withdrawal of ₦X is being processed." |

A **first** payout account is not subject to the 48-hour change hold, unless a security cooldown is active (Part 4B). This lets new Sharers withdraw straight away while keeping protection against account takeover.

### 4.2 Returning withdrawal (verified account and PIN exist)

| Step | Screen |
|---|---|
| 1 | Saved account shown: "Access Bank ******4321 · JOHN DOE" with a small **Change account** link |
| 2 | How much? |
| 3 | Review |
| 4 | Enter PIN |
| 5 | Done |

### 4.3 Changing the bank account from the window

- **Change account** runs steps 1–4 of §4.1 (same backend as Settings), including "Confirm it's you" (Part 4C).
- After a change, the existing 48-hour payout hold applies. The window says: "For your security, withdrawals to your new account will be available from [date/time]. We've emailed you about this change." and ends.

### 4.4 Which steps appear (decided by the server)

When the window opens, the client calls one endpoint (e.g. `GET /wallet/withdraw/status`) that returns only:

```
{
  "available_balance_kobo": 1250000,
  "pending_earnings_kobo": 400000,
  "payout_account": { "bank_name": "...", "last4": "4321", "account_name": "...", "status": "verified" } | null,
  "has_pin": true,
  "pin_locked": false,
  "blocked_until": null,          // latest of payout hold and security cooldown, if in the future
  "block_reason": null,           // "payout_change" | "security_change" | "pin_reset" | "pin_locked" | "account_review"
  "inflight_withdrawal": false,
  "limits": { "min_kobo": ..., "max_kobo": ..., "remaining_today_kobo": ... }
}
```

The client uses this only to choose screens. **Every rule is re-checked on the server** when the withdrawal is confirmed.

### 4.5 Blocked states (window shows a message instead of the amount step)

| Situation | Message |
|---|---|
| Account pending review | "Your payout account is being reviewed. You can withdraw once it's approved. This usually takes {{PAYOUT_REVIEW_TIME_TEXT}}." + "Use a different account" option |
| Account rejected | "We couldn't approve your payout account: [reason]. Please add a bank account in your own name." → Add account |
| Payout change hold | "For your security, withdrawals to your new account are available from [date/time]." |
| Security cooldown | "Because your account details were recently changed, withdrawals are paused until [date/time]." |
| PIN locked | "Your withdrawal PIN is locked after too many wrong attempts. Reset your PIN to continue." → Reset PIN |
| In-flight withdrawal [W6] | "You already have a withdrawal in progress." |
| Below minimum balance | "You need at least ₦{{MIN_WITHDRAWAL_NGN}} available to withdraw." |

---

## PART 4A — WITHDRAWAL PIN

### 4A.1 Rules

- Length per [DECISION W11]; digits only.
- Rejected PINs: all same digit (`0000`, `1111`…), simple sequences (`1234`, `4321`, `0123`…), and the last digits of the user's phone number.
- Stored only as a hash using the **existing password-hashing library** (e.g. bcrypt). Never stored, logged or returned in plain text.
- Verified on the server with a constant-time hash comparison.
- Required for **every** withdrawal confirmation.
- Separate from the account password. Never accept the password in place of the PIN, or vice versa.

### 4A.2 Set PIN (no PIN yet)

- Requires "Confirm it's you" (Part 4C): password for email/password users, email code for Google-only users. If the user has just confirmed in the same Withdraw window (step 4 of §4.1), the same confirmation covers setting the PIN — don't ask twice.
- Enter PIN, confirm PIN.
- Email + in-app security alert: "A withdrawal PIN was set on your SplitRush account."
- Audit log entry.

### 4A.3 Change PIN (knows current PIN)

- Current PIN + new PIN + confirm.
- Wrong current PIN counts toward lockout.
- Security alert email + audit log.
- No cooldown (the user proved they know the old PIN).

### 4A.4 Forgot / reset PIN

| Step | Email/password users | Google-only users |
|---|---|---|
| 1 | Enter account password | — |
| 2 | Enter 6-digit code emailed to their verified address | Enter 6-digit code emailed to their verified address |
| 3 | Enter new PIN twice | Enter new PIN twice |

Then for both:
4. PIN replaced, failed-attempt counter cleared, lock removed.
5. **Security cooldown starts** [DECISION W12].
6. Security alert email + audit log.

Email codes follow the rules in Part 4C.

### 4A.5 Lockout [DECISION W13]

- Each wrong PIN increments a counter; a correct PIN resets it.
- At 5 wrong attempts: PIN locked; withdrawals blocked; email alert "Your withdrawal PIN was locked after several wrong attempts. If this wasn't you, change your password now."
- Unlock only by reset (§4A.4).

### 4A.6 Where the PIN is managed

- **Withdraw window:** set PIN (first time), enter PIN, link to reset when locked.
- **Settings → Security → Withdrawal PIN:** set, change, reset.
- Both use the same backend.

---

## PART 4B — SECURITY COOLDOWNS

Withdrawals are paused for `{{SECURITY_COOLDOWN_HOURS}}` hours [DECISION W12] after any of:

- Password change
- Email change (completed)
- Phone number change (completed)
- PIN reset (not a normal PIN change)

Implementation:

- Store a user-level timestamp such as `withdrawals_blocked_until`. On each event, set it to `GREATEST(existing, NOW() + cooldown)`.
- Set it inside the **existing** handlers for those events (Settings code), in the same transaction as the change.
- The withdrawal confirm endpoint rejects requests while `withdrawals_blocked_until > NOW()`.
- The payout-account 48-hour hold (`withdrawals_enabled_at` on the payout account) remains separate. Eligibility requires **both** to have passed.
- The security alert email for each event mentions the pause: "For your protection, withdrawals are paused until [time]."

---

## PART 4C — "CONFIRM IT'S YOU" (RE-AUTHENTICATION)

Some sensitive actions need the user to prove again that they are the account owner, even though they are already signed in.

### 4C.1 When it's required

| Action | Required |
|---|---|
| Add a payout account | Yes |
| Change a payout account | Yes |
| Set a withdrawal PIN for the first time | Yes (skipped if already confirmed in the same Withdraw window within the grant time) |
| Reset a forgotten PIN | Yes (see §4A.4) |
| Change PIN (knows current PIN) | No — the current PIN is the proof |
| Each withdrawal | No — the PIN is the proof |

### 4C.2 Which method

Decided **on the server** from how the account signs in:

| Account type | Method |
|---|---|
| Has a SplitRush password (email/password, or both password and Google) | Enter SplitRush password |
| Google-only (no SplitRush password) | Enter a 6-digit code sent to the account's verified email |

The client never chooses the method; it asks the server which one to show.

### 4C.3 Email code rules

- 6 random digits from a cryptographically secure generator (e.g. `crypto.randomInt`).
- Stored only as a hash; never logged or returned.
- Expires after 10 minutes; single use; max 5 wrong attempts, then a new code is needed.
- Max 3 codes sent per hour per user.
- Tied to the user **and** the purpose (`payout_account`, `pin_set`, `pin_reset`). A code issued for one purpose cannot be used for another.
- Sent with the existing email service. Message: "Your SplitRush confirmation code is 123456. It expires in 10 minutes. Never share this code with anyone, including SplitRush staff."
- Reuse the existing verification-token table if one exists.

### 4C.4 Confirmation grant

- After a correct password or code, the server stores a short-lived grant in the **server-side session**: purpose + expiry (10 minutes).
- The protected action checks for a valid grant for that purpose, then consumes it (one use), except that a `payout_account` grant may also cover `pin_set` within the same Withdraw window session.
- The browser never sends a "confirmed" flag that the server trusts.

### 4C.5 A note on Google-only accounts

For many Google users, their Google login and their email inbox are the same account. If an attacker controls that Google account, they may also receive the email code. The email code is therefore not the main protection for these users. Their money is protected by the combination of:

- the withdrawal PIN (not stored in Google),
- the 48-hour hold on payout account changes,
- the 24-hour security cooldown,
- alert emails on every sensitive change and every withdrawal,
- name matching on payout accounts and admin review for large withdrawals.

Do not remove any of these for Google-only users.

### 4C.6 Out of scope

- Re-authenticating through a fresh Google sign-in.
- Letting Google-only users create a SplitRush password.
- SMS codes.

---

## PART 4D — LEGAL NAME, NAME MATCHING AND PAYOUT-ACCOUNT REVIEW

### 4D.1 Why a separate legal name

The bank-resolved account name must be compared with a name the user **cannot freely change**. If it were compared with the editable display name, an attacker who takes over an account could change the display name to match their own bank account and pass the check.

SplitRush therefore keeps two names:

| Name | Used for | Who can change it |
|---|---|---|
| **Display name** | Listings, orders, public-facing areas | User, any time (Settings) |
| **Legal name** | Payout-account name matching only | Per [DECISION W14] |

Changing the display name never affects the legal name or any payout account.

### 4D.2 Legal name rules

- Source: the first and last name given at signup. For Google sign-ups, the name from the Google profile at signup. [VERIFY which columns hold these today]
- Existing users: in Stage 2, report what name data exists. The migration copies it into `legal_name`. Do not guess for users with no usable name; leave it empty and require it before their first payout account.
- If `legal_name` is empty, the Withdraw window (and Settings) asks for it before step 1: "Enter your full name as it appears on your bank account." This counts as a legal-name change for audit purposes but does not start a cooldown when it's the first time it's set.
- Validation: 2–100 characters; letters, spaces, hyphens, apostrophes and full stops; at least two words.
- Editing [DECISION W14]:
  - **A:** editable in Settings until the user has a `verified` payout account; then read-only with "To change your legal name, contact support."
  - **B:** support-only from the start.
- Every change after the first set: "Confirm it's you" (Part 4C), audit log, security alert email, and the W12 security cooldown.
- Support-made changes are recorded in the audit log with the admin's ID.
- Never shown publicly.

### 4D.3 Matching rule

1. Normalise both names: uppercase; remove punctuation; collapse spaces; remove common titles and honorifics (`MR`, `MRS`, `MISS`, `MS`, `DR`, `CHIEF`, `ALHAJI`, `ALHAJA`, `ENGR`, `PASTOR`, `PROF`); split into words; ignore single-letter words.
2. **Match** if at least **two** words are shared, in any order.
   - "John Doe" vs "DOE JOHN CHUKWUEMEKA" → match.
   - "Johnny Doe" vs "JOHN DOE" → one shared word → review.
   - "Mary Okafor" vs "MARY ADEBAYO" → one shared word → review.
3. If the legal name has fewer than two usable words, always send to review.
4. No fuzzy or "sounds like" matching in the MVP.

### 4D.4 Automatic review flags

A new payout account goes to `pending_review` (never auto-verified) if **any** of these are true:

| Flag | Reason |
|---|---|
| Name does not match (§4D.3) | Possibly someone else's account |
| Same bank account is active on another SplitRush user | Possible fraud ring or shared account |
| Added within the security cooldown window (Part 4B) | Possible account takeover |
| Resolved name looks like a business (contains `LTD`, `LIMITED`, `VENTURES`, `ENTERPRISES`, `ENTERPRISE`, `NIG`, `SERVICES`, `GLOBAL`, `CONCEPT`, `STORES`) and the user is not a business | Business accounts need a human check |

Message to the Sharer (name mismatch example):

> "The name on this bank account (MARY OKAFOR) doesn't match the name on your SplitRush account (John Doe). Our team will review it before you can withdraw to it. This usually takes {{PAYOUT_REVIEW_TIME_TEXT}}. You can also add a different account in your own name."

For other flags, use a neutral message without revealing the exact rule: "This account needs a quick review before you can withdraw to it."

To detect the same account on multiple users, store a **fingerprint**: an HMAC-SHA256 of `bank_code + account_number`, keyed with a secret from environment variables (`PAYOUT_FINGERPRINT_KEY`). Never store or compare raw account numbers for this.

### 4D.5 Admin review screen

An admin-only page, **Payout account reviews**, next to the large-withdrawal reviews from §5.7 (same admin area and role check).

**List** (oldest first): date added, user display name, user legal name, masked email, bank, last 4 digits, bank-resolved name, flags, whether it's a first account or a change, and whether a security change happened in the last 7 days.

**Actions:**

| Action | Result |
|---|---|
| **Approve** (optional note) | Status `verified`. First account: withdrawable immediately (unless a cooldown is active). Change of account: the 48-hour hold still runs from when the account was added. Email: "Your payout account has been approved." |
| **Reject** (reason required, chosen from a list + optional note) | Status `rejected`, `is_active = false`. Previous verified account (if this was a change) stays active. Email with the reason and "Please add a bank account in your own name." |
| **Request info** (optional for MVP) | Status stays `pending_review`; email asks the user to contact support with a screenshot of their bank app showing the account name. |

Rejection reasons (shown to the user): "Account name doesn't match your SplitRush account", "Account belongs to someone else", "Business account not accepted", "Unable to verify this account".

**Rules:**
- Admin role checked on the server for every request; CSRF on actions.
- Every decision recorded: admin ID, time, decision, reason, note (audit log + columns on the payout account).
- Admins see only masked account numbers.
- Owner alert [W8] when an account enters review.
- If no admin area exists, propose a minimal one in Stage 3 (shared with §5.7).

### 4D.6 Suggested guidance for reviewers (internal, not shown to users)

- Approve: nickname vs full name, married/maiden name, reordered or shortened names, with no other flags.
- Ask for info: unclear cases. A screenshot of the bank app showing the name is enough; do not request ID documents unless the Privacy Policy covers them.
- Reject: a clearly different person, an account used by another SplitRush user, or a mismatch added right after a security change.

---

## PART 5 — WITHDRAWAL REQUEST FLOW

### 5.1 Amount input and review (client)

1. The Withdraw window (Part 4) shows **available balance** (from server) and, separately and read-only, **pending earnings** with "Pending earnings can't be withdrawn yet."
2. Sharer enters an amount in naira (whole naira only for MVP).
3. Review screen (values calculated **by the server** via a quote endpoint):
   - Withdrawal amount
   - Transfer fee [DECISION W2]
   - Amount you'll receive
   - Bank, masked account number, account name
   - If above `{{MANUAL_REVIEW_THRESHOLD_NGN}}`: "Withdrawals above ₦X are checked by our team before sending."
4. Sharer enters their **withdrawal PIN** and confirms.

The confirm request sends only the amount, the PIN and a one-time **idempotency key** (UUID generated when the review screen loads), over HTTPS. Never send balances, fees, recipient codes or user IDs from the browser. Clear the PIN field from the page after submission.

### 5.2 Server validation (in this order)

1. Authenticated user; user ID from session only; user is a Sharer.
2. Rate limit (Part 12).
3. Idempotency key is a valid UUID; if already used by this user, return the existing withdrawal.
4. PIN exists and is not locked (Part 4A).
5. **PIN is correct** — on failure, increment the counter (lock at 5) and return "Incorrect PIN. X attempts left." No other details.
6. Security cooldown has passed (`withdrawals_blocked_until <= NOW()`) (Part 4B).
7. Eligible payout account: `verified`, `is_active`, `withdrawals_enabled_at <= NOW()`, `recipient_code` present.
8. Amount is a positive integer of naira, converted to kobo on the server.
9. Amount ≥ minimum and ≤ maximum [W3].
10. Daily total (successful + in-flight today) + amount ≤ daily limit [W3].

### 5.3 Reserve funds (one database transaction)

```
BEGIN;
  -- 1. Idempotency: if a withdrawal with this (user_id, idempotency_key) exists, return it unchanged.
  -- 2. Lock the Sharer's wallet row.
  SELECT available_balance_kobo FROM sharer_wallets WHERE user_id = $1 FOR UPDATE;
  -- 3. [W6] Check no pending/processing withdrawal exists for this user (also enforced by unique index).
  -- 4. Check available_balance_kobo >= amount_kobo (amount debited from wallet; fee handling per W2).
  -- 5. Generate transfer reference (5.4).
  -- 6. INSERT withdrawal (status 'pending', amount, fee, net, recipient_code snapshot, reference, idempotency_key).
  -- 7. Debit available balance and INSERT ledger entry 'withdrawal_reserve' linked to the withdrawal.
  -- 8. INSERT withdrawal_status_history row (null → pending).
COMMIT;
```

Adapt table and column names to the real schema. If the wallet uses a ledger instead of a balance column, compute the available balance from the ledger inside the same transaction with an appropriate lock (e.g. lock the wallet/user row first). [VERIFY]

If any step fails, roll back; nothing is reserved.

**Concurrency rule:** two simultaneous requests must never both succeed against the same available balance. The row lock plus the W6 unique index guarantee this.

### 5.4 Transfer reference

- Format: lowercase letters, digits, `-` and `_` only; 16–50 characters.
- Recommended: `wd_` + UUID v4 without uppercase, e.g. `wd_3f2b9c1e-8a4d-4c7e-9b1a-2d5e6f7a8b9c`.
- Unique in the database (unique index).
- Generated once and **never changed**. Every retry for this withdrawal uses the same reference.

### 5.5 Initiate the transfer (after commit)

If the withdrawal requires review (§5.7), **do not** call Paystack yet.

Otherwise, call Paystack **after** the reservation transaction commits:

```
POST https://api.paystack.co/transfer
{
  "source": "balance",
  "amount": <amount sent to recipient, in kobo>,
  "currency": "NGN",
  "recipient": "<recipient_code>",
  "reference": "<transfer reference>",
  "reason": "SplitRush earnings withdrawal"
}
```

The `amount` sent is the amount the Sharer receives (per W2). Confirm with the official docs whether the fee is charged on top from the balance. [VERIFY]

Handle the response:

| Response | Meaning | Action |
|---|---|---|
| 200, `data.status` = `pending` / `received` / `queued` | Accepted, in progress | Status → `processing`; store `transfer_code`. Wait for webhook/reconciliation. |
| 200, `data.status` = `success` | Accepted (test mode often returns this immediately) | Status → `processing`; store `transfer_code`. Finalise only via webhook or Verify Transfer. |
| 200, `data.status` = `otp` | OTP is still on — misconfiguration | Status stays `processing`; alert owner [W8]; never auto-finalise. Reconciliation will resolve it (`abandoned` after 30 min → failed + release). |
| 4xx "balance is not enough" | Transfer not created | [DECISION W5]. A: keep `pending`, set `next_attempt_at`, alert owner. B: `rejected` + release. |
| 4xx invalid/inactive recipient or invalid bank | Transfer not created | `failed` + release + tell Sharer to update payout account. |
| 4xx duplicate reference | A transfer with this reference already exists | Call Verify Transfer by reference and adopt its result. Never create a new reference. |
| Timeout, network error, 5xx | **Unknown** whether the transfer was created | Keep `pending`, set `initiation_uncertain = true`. Reconciliation (Part 8) decides. **Never** create a new transfer with a new reference. |

Never pass raw Paystack error bodies to the browser.

### 5.6 What the Sharer sees after confirming

"Your withdrawal of ₦X is being processed. You'll be notified when it's complete." The new entry appears in withdrawal history as **Processing** (or **Under review**, §5.7). An email confirms the request: "₦X withdrawal to Access Bank ******4321 requested. If this wasn't you, change your password and contact support now."

### 5.7 Large-withdrawal review [DECISION W7]

- If `amount_kobo` > threshold, the reservation transaction sets `requires_review = true`. Funds are reserved; no transfer is sent.
- Sharer sees **Under review**.
- An admin approves or rejects:
  - **Approve** → record reviewer and time, then initiate the transfer (§5.5) with the existing reference.
  - **Reject** → status `rejected`, reason recorded, funds released once, Sharer notified.
- Use the existing admin area if one exists. If none exists, propose in Stage 3 a minimal admin-only page (list, approve, reject) protected by an admin role check. Never expose it to normal users.
- Owner alert [W8] when a withdrawal enters review.

---

## PART 6 — TRANSFER APPROVAL URL [DECISION W4]

A POST endpoint Paystack calls before processing each transfer.

- Verify the request comes from Paystack using the method in the official transfer-approval docs. [VERIFY]
- Look up the withdrawal by `reference`.
- Respond **200 (approve)** only if all are true:
  - The withdrawal exists and is `pending` or `processing`.
  - Amount and `recipient_code` match the stored record.
  - Currency is NGN.
- Otherwise respond **400 (reject)**. Record the rejection; the webhook/reconciliation then marks the withdrawal `rejected` and releases funds.
- Must respond within a few seconds: one indexed query, no external calls, no emails. Slow responses cause Paystack to mark transfers `blocked`.
- Not behind session auth or CSRF (Paystack calls it), but rate-limited and logged.

---

## PART 7 — WEBHOOK HANDLING

### 7.1 Endpoint

Extend the **existing** Paystack webhook endpoint (the one handling DVA `charge.success`). Add handlers for:

- `transfer.success`
- `transfer.failed`
- `transfer.reversed`

### 7.2 Signature verification [DECISION W10]

- Use the **raw request body** exactly as received (e.g. `express.raw({ type: 'application/json' })` on this route only). Re-serialising JSON breaks signatures.
- Verify using the method the official webhooks doc currently recommends (webhook signing secret). Keep the secret in environment variables.
- If the existing route uses the older `x-paystack-signature` (HMAC SHA512 of the raw body with the secret key), report it; do not run two different verification methods on the same route without a decision.
- Use a constant-time comparison (`crypto.timingSafeEqual`).
- Invalid signature → respond 401, log a warning (no body), do nothing else.

### 7.3 Respond fast

Verify, store the event, respond **200** quickly. Do heavy work (emails) after the response or in a job, but the status update itself must be committed before or reliably after responding. Never return non-200 for events you have already stored, or Paystack will keep retrying.

### 7.4 Idempotency

- Store every verified event in a `webhook_events` table with a unique key (Paystack event ID if provided; otherwise `event + data.reference + data.status`). [VERIFY payload fields]
- Insert with `ON CONFLICT DO NOTHING`. If the event was already stored and processed, respond 200 and stop.

### 7.5 Processing (one database transaction)

```
BEGIN;
  SELECT * FROM withdrawals WHERE transfer_reference = $ref FOR UPDATE;
  -- Unknown reference → log, mark event 'ignored', COMMIT, return.
  -- Check amount and recipient in the event match the record; mismatch → alert owner, do not change money.
  -- Apply the state machine (Part 9). If the transition is not allowed, mark event 'ignored'.
  -- On failed/reversed/rejected: INSERT ledger 'withdrawal_release' (unique per withdrawal) and credit available balance.
  -- INSERT withdrawal_status_history row.
  -- Mark webhook event processed.
COMMIT;
```

### 7.6 Fund release must happen at most once

The `withdrawal_release` ledger entry has a unique constraint on `withdrawal_id`. If it already exists, do not credit again. This protects against duplicate webhooks, a webhook racing with reconciliation, and `failed` followed by `reversed`.

---

## PART 8 — RECONCILIATION JOB

Webhooks can be delayed or lost. A scheduled job [DECISION W9] settles stuck withdrawals.

Every run:

1. Select withdrawals in `pending` or `processing` older than 5 minutes (and `pending` with `next_attempt_at <= NOW()`), oldest first, small batch, `FOR UPDATE SKIP LOCKED`.
2. For each, call `GET https://api.paystack.co/transfer/verify/{reference}`.
3. Apply results through the **same** state-machine function used by webhooks:

| Verify result | Action |
|---|---|
| `success` | → `successful` |
| `failed`, `abandoned`, `blocked`, `rejected` | → `failed` (or `rejected`) + release |
| `reversed` | → `reversed` + release |
| `pending`, `received`, `queued`, `otp` | Leave `processing`; if older than 2 hours, alert owner |
| Not found (transfer never created) | If `initiation_uncertain` or W5-A retry is due: call Initiate Transfer again with the **same reference** |

4. Alert the owner [W8] for: Paystack balance too low, `otp` status, transfers stuck > 24 hours, amount/recipient mismatches.

Optionally check `GET https://api.paystack.co/balance` before retrying W5-A withdrawals.

---

## PART 9 — STATUSES

### 9.1 SplitRush statuses

| Status | Meaning | Sharer sees |
|---|---|---|
| `pending` | Recorded and funds reserved; transfer not yet accepted by Paystack (or waiting to retry) | Processing (or **Under review** if `requires_review` and not yet approved) |
| `processing` | Accepted by Paystack; awaiting final result | Processing |
| `successful` | Paystack confirmed success | Paid |
| `failed` | Paystack could not complete it; funds returned to available balance | Failed — funds returned |
| `reversed` | Bank reversed it; funds returned to available balance | Reversed — funds returned |
| `rejected` | Refused by SplitRush (approval URL, manual review or W5-B); funds returned | Not processed — funds returned |

### 9.2 Allowed transitions

```
pending     → processing | failed | rejected
processing  → successful | failed | reversed | rejected
successful  → reversed
failed, reversed, rejected → (terminal)
```

Every transition writes a `withdrawal_status_history` row (from, to, source: `api` / `webhook` / `reconcile` / `admin`, Paystack status, reason, timestamp).

### 9.3 Mapping Paystack statuses

| Paystack | SplitRush |
|---|---|
| `pending`, `received`, `queued`, `otp` | `processing` |
| `success` | `successful` |
| `failed`, `abandoned`, `blocked` | `failed` |
| `rejected` | `rejected` |
| `reversed` | `reversed` |

### 9.4 Note on "successful"

A successful Paystack transfer means it was processed; the bank credit may take a little longer. Sharer-facing text: "Paid — sent to Access Bank ******4321. It may take a few minutes to reflect in your account."

---

## PART 10 — USER INTERFACE

Follow `design/DESIGN.md` and existing wallet components. No hardcoded colours.

### 10.1 Sharer earnings balance

- **Available balance** (large) and **Pending earnings** (smaller, with "Pending earnings can't be withdrawn yet") — both from server.
- **Withdraw** button always visible; it opens the Withdraw window, which explains any blocked state (§4.5) instead of the button silently doing nothing.

### 10.2 Withdraw window

- Modal on desktop, full-screen sheet on mobile; step indicator (e.g. "Step 2 of 4"); Back and Close on every step.
- Steps per Part 4. Only the needed steps are shown.
- Bank step: searchable bank list; account number with `inputmode="numeric"`, `maxlength="10"`.
- Name confirmation shows the bank-resolved name prominently with "Is this your account?"
- PIN entry: separate digit boxes or one `inputmode="numeric"` field with `autocomplete="off"`, masked; never stored in browser storage.
- Amount step: numeric keyboard, optional "Max" button, inline limit messages from the server.
- Review step: server-calculated amount, fee, amount received, destination.
- Confirm disables on click (no double submit); idempotency key included.
- Focus is trapped in the window; Esc closes (except while a confirm request is in flight).

### 10.3 Withdrawal history

List (newest first): date, amount, fee, amount received, destination (masked), status badge with text, reference (copyable, for support). Failed/reversed/rejected rows show "Funds returned to your available balance."

### 10.4 States

Loading, empty ("No withdrawals yet"), error and success states for every server-loaded section. Never show sample data.

### 10.5 Copy

| Situation | Message |
|---|---|
| Below minimum | "The minimum withdrawal is ₦{{MIN_WITHDRAWAL_NGN}}." |
| Above available | "You can withdraw up to ₦X right now." |
| Daily limit reached | "You've reached today's withdrawal limit. Try again tomorrow." |
| Wrong PIN | "Incorrect PIN. You have X attempts left." |
| PIN locked | "Your withdrawal PIN is locked. Reset it to continue." |
| Weak PIN | "Choose a PIN that isn't a simple pattern like 1234 or 0000." |
| Under review | "Withdrawals above ₦X are checked by our team before sending. We'll notify you once it's approved." |
| In-flight exists [W6] | "You already have a withdrawal in progress. You can make another once it's complete." |
| Submitted | "Your withdrawal of ₦X is being processed. We'll notify you when it's complete." |
| Successful | "₦X has been sent to Access Bank ******4321." |
| Failed / reversed | "Your withdrawal of ₦X couldn't be completed. The money is back in your available balance." |
| Generic | "Something went wrong. Please try again." |

---

## PART 11 — DATABASE

Reuse existing tables and conventions first. Propose only what's missing in Stage 3.

```sql
-- Withdrawals (only if no suitable table exists)
CREATE TABLE withdrawals (
  id                    BIGSERIAL PRIMARY KEY,
  user_id               BIGINT       NOT NULL REFERENCES users(id),
  payout_account_id     BIGINT       NOT NULL REFERENCES payout_accounts(id),
  recipient_code        VARCHAR(50)  NOT NULL,            -- snapshot at request time
  amount_kobo           BIGINT       NOT NULL CHECK (amount_kobo > 0),   -- debited from wallet
  fee_kobo              BIGINT       NOT NULL DEFAULT 0 CHECK (fee_kobo >= 0),
  net_amount_kobo       BIGINT       NOT NULL CHECK (net_amount_kobo > 0), -- sent to bank
  currency              CHAR(3)      NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  transfer_reference    VARCHAR(50)  NOT NULL UNIQUE,
  transfer_code         VARCHAR(50)  NULL,
  idempotency_key       UUID         NOT NULL,
  status                VARCHAR(20)  NOT NULL
                        CHECK (status IN ('pending','processing','successful','failed','reversed','rejected')),
  paystack_status       VARCHAR(20)  NULL,
  failure_reason        TEXT         NULL,
  initiation_uncertain  BOOLEAN      NOT NULL DEFAULT FALSE,
  requires_review       BOOLEAN      NOT NULL DEFAULT FALSE,
  reviewed_by           BIGINT       NULL REFERENCES users(id),
  reviewed_at           TIMESTAMPTZ  NULL,
  review_decision       VARCHAR(10)  NULL CHECK (review_decision IN ('approved','rejected')),
  attempt_count         SMALLINT     NOT NULL DEFAULT 0,
  next_attempt_at       TIMESTAMPTZ  NULL,
  completed_at          TIMESTAMPTZ  NULL,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, idempotency_key)
);

-- [W6] one in-flight withdrawal per Sharer
CREATE UNIQUE INDEX withdrawals_one_inflight
  ON withdrawals (user_id) WHERE status IN ('pending','processing');

CREATE INDEX withdrawals_reconcile_idx
  ON withdrawals (status, updated_at) WHERE status IN ('pending','processing');

-- Status history / audit trail
CREATE TABLE withdrawal_status_history (
  id               BIGSERIAL PRIMARY KEY,
  withdrawal_id    BIGINT      NOT NULL REFERENCES withdrawals(id),
  from_status      VARCHAR(20) NULL,
  to_status        VARCHAR(20) NOT NULL,
  source           VARCHAR(20) NOT NULL CHECK (source IN ('api','webhook','reconcile','approval','admin')),
  paystack_status  VARCHAR(20) NULL,
  reason           TEXT        NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Webhook events (extend the existing table if the DVA webhook already stores events)
CREATE TABLE webhook_events (
  id            BIGSERIAL PRIMARY KEY,
  provider      VARCHAR(20) NOT NULL DEFAULT 'paystack',
  event_key     VARCHAR(150) NOT NULL UNIQUE,
  event_type    VARCHAR(50)  NOT NULL,
  payload       JSONB        NOT NULL,
  status        VARCHAR(20)  NOT NULL DEFAULT 'received'
                CHECK (status IN ('received','processed','ignored','error')),
  received_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  processed_at  TIMESTAMPTZ  NULL
);
```

```sql
-- Withdrawal PIN (only if the Settings update has not already created it)
CREATE TABLE withdrawal_pins (
  user_id              BIGINT PRIMARY KEY REFERENCES users(id),
  pin_hash             VARCHAR(255) NOT NULL,
  failed_attempts      SMALLINT     NOT NULL DEFAULT 0,
  locked_at            TIMESTAMPTZ  NULL,
  set_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- PIN reset codes: reuse the existing pending-verification/token table from Settings if one exists.

-- Security cooldown (column on users, only if no equivalent exists)
ALTER TABLE users ADD COLUMN withdrawals_blocked_until TIMESTAMPTZ NULL;

-- Legal name (Part 4D)
ALTER TABLE users ADD COLUMN legal_name VARCHAR(100) NULL;
ALTER TABLE users ADD COLUMN legal_name_updated_at TIMESTAMPTZ NULL;

-- Payout account review and fingerprint (extend the existing payout table from Settings)
ALTER TABLE payout_accounts ADD COLUMN account_fingerprint CHAR(64) NULL;   -- HMAC-SHA256 hex
ALTER TABLE payout_accounts ADD COLUMN review_flags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE payout_accounts ADD COLUMN reviewed_by BIGINT NULL REFERENCES users(id);
ALTER TABLE payout_accounts ADD COLUMN reviewed_at TIMESTAMPTZ NULL;
ALTER TABLE payout_accounts ADD COLUMN review_reason VARCHAR(100) NULL;
ALTER TABLE payout_accounts ADD COLUMN review_note TEXT NULL;
CREATE INDEX payout_accounts_fingerprint_idx ON payout_accounts (account_fingerprint) WHERE is_active;
CREATE INDEX payout_accounts_review_idx ON payout_accounts (created_at) WHERE status = 'pending_review';
```

**Ledger entries** (use the existing Sharer wallet ledger if one exists):
- `withdrawal_reserve` — debit at request time; unique per `withdrawal_id`.
- `withdrawal_release` — credit on failed/reversed/rejected; unique per `withdrawal_id`.
- No entry on success (the reservation becomes final).

Adapt types and foreign keys to the real schema. Migrations use the project's existing tool and run only after plan approval.

Do not store full bank account numbers in `withdrawals`; the payout account record and `recipient_code` are enough.

---

## PART 12 — SECURITY

1. Withdrawal routes require authentication; Sharer role checked on the server.
2. User ID from the session only; every query scoped by `user_id`. No IDOR.
3. CSRF on withdrawal form submissions.
4. Server-side validation of every input; browser never supplies balance, fee, recipient or user ID.
5. Parameterised SQL only.
6. Database transaction + `SELECT … FOR UPDATE` for reservation and every status change.
7. Idempotency key on requests; unique transfer reference; unique release entry.
8. Webhook: raw body, current signature method, constant-time compare, idempotent storage.
9. Approval URL validates against stored records only.
10. Rate limits:

| Action | Limit |
|---|---|
| Withdrawal quote | 30 per hour per user |
| Withdrawal confirm | 5 per hour per user |
| PIN attempts | Lock after 5 consecutive wrong PINs (W13), regardless of rate limit |
| Email confirmation / PIN reset code send (shared) | 3 per hour per user |
| Email code attempts | 5 wrong attempts per code, then the code is invalid |
| Password re-entry (Confirm it's you) | 5 wrong attempts per 15 minutes per user |
| Withdraw status endpoint | 60 per hour per user |
| Approval URL | Generous (Paystack traffic) but logged |
| Webhook | No user limit; signature required |

11. Audit trail: every status change in `withdrawal_status_history`; payout account changes per SETTINGS.md.
12. Logs never contain secret keys, signing secrets, full account numbers or full webhook payloads with personal data at info level.
13. Errors never expose Paystack responses, SQL or stack traces.

---

## PART 13 — NOTIFICATIONS

Mandatory (cannot be switched off, per `design/SETTINGS.md` §6.2):

| Event | In-app | Email |
|---|---|---|
| Withdrawal submitted (includes "If this wasn't you…") | Yes | Yes |
| Withdrawal under review | Yes | Yes |
| Withdrawal successful | Yes | Yes |
| Withdrawal failed / reversed / rejected (funds returned) | Yes | Yes |
| Withdrawal PIN set / changed / reset | Yes | Yes |
| Withdrawal PIN locked | Yes | Yes |
| Withdrawals paused after a security change (with end time) | Yes | Yes |

Owner alerts [W8]: low Paystack balance, `otp` status seen, transfers stuck > 24 hours, amount/recipient mismatch, invalid webhook signatures spike.

Use the existing notification and email systems. No new email provider.

---

## PART 14 — TESTING

### 14.1 Test-mode setup

- Use test keys only.
- Paystack test bank account for Nigeria: account number `1000000001`, bank code `057` (Zenith Bank). [VERIFY in get-started doc]
- Test transfers usually complete immediately with `success`, so **failed and reversed cannot be triggered by real test transfers**. Test them by sending correctly signed simulated webhook payloads to the local endpoint (write a small test script that signs payloads with the test secret).
- Expose the local webhook with a tunnel only during testing; never commit tunnel URLs or secrets.

### 14.2 Cases

**Payout account (from SETTINGS.md)**
- [ ] Bank list loads; resolve succeeds; invalid bank/account rejected; recipient created; `recipient_code` stored.

**Withdraw window flow**
- [ ] First-time user: bank → name confirm → password → create PIN → amount → review → PIN → done.
- [ ] Name mismatch → account `pending_review`, window stops, no withdrawal possible.
- [ ] Returning user sees saved account and goes straight to amount.
- [ ] Change account from the window → 48-hour hold message; withdrawal blocked server-side.
- [ ] First payout account is withdrawable immediately (no 48-hour hold) when no cooldown is active.
- [ ] Window and Settings use the same payout and PIN backend (no duplicate endpoints).

**Confirm it's you (Part 4C)**
- [ ] Email/password user is asked for password; wrong password rejected and rate-limited.
- [ ] Google-only user is asked for an emailed code, never a password field.
- [ ] User with both password and Google is asked for the password.
- [ ] Code expires after 10 minutes, works once, fails after 5 wrong tries.
- [ ] Code issued for `pin_reset` cannot be used to add a payout account (purpose binding).
- [ ] Grant expires after 10 minutes and is single-use; sending a fake "confirmed" flag from the browser does nothing.
- [ ] Google-only user can complete the full first-time flow: bank → name confirm → email code → create PIN → withdraw.
- [ ] Google-only user can reset a locked PIN with an email code; cooldown starts.

**Legal name and payout review (Part 4D)**
- [ ] Name matching uses the legal name; changing the display name has no effect on matching.
- [ ] "John Doe" vs "DOE JOHN CHUKWUEMEKA" auto-verifies; "Johnny Doe" vs "JOHN DOE" goes to review.
- [ ] Titles (MR, ALHAJI, DR…) are ignored when matching.
- [ ] Empty legal name: user is asked for it before adding a bank account.
- [ ] Legal-name change after the first set requires "Confirm it's you", is audited, alerts by email and starts the cooldown.
- [ ] With W14 = A, legal name becomes read-only after a verified payout account exists.
- [ ] Same bank account on two users → second goes to review; raw account numbers are never compared or stored for this.
- [ ] Account added during a cooldown → review.
- [ ] Business-looking name → review.
- [ ] Admin approve → verified, user emailed; first account withdrawable, changed account still respects 48-hour hold.
- [ ] Admin reject → rejected and inactive; previous verified account remains active; user emailed with reason.
- [ ] Non-admins cannot see or use the review screen.
- [ ] Pending-review and rejected accounts cannot receive withdrawals (server-side test).

**PIN**
- [ ] Weak PINs (0000, 1234, phone-number digits) rejected.
- [ ] PIN stored only as a hash; never in logs or responses.
- [ ] Wrong PIN → counter increments; correct PIN resets it; 5 wrong → locked + email.
- [ ] Locked PIN blocks withdrawals until reset.
- [ ] Reset requires password + emailed code (email/password users) or emailed code (Google-only users); starts the security cooldown.
- [ ] Password cannot be used as PIN input and vice versa.

**Security cooldown**
- [ ] Password, email, phone change and PIN reset each block withdrawals for the cooldown period (server-side).
- [ ] Normal PIN change does not trigger cooldown.
- [ ] Cooldown and 48-hour payout hold are both enforced.

**Large-withdrawal review**
- [ ] Above threshold → `requires_review`, funds reserved, no Paystack call.
- [ ] Admin approve → transfer sent with original reference.
- [ ] Admin reject → `rejected`, funds released once.
- [ ] Non-admins cannot access review endpoints.

**Request**
- [ ] Amount below minimum, above maximum, above available balance → rejected.
- [ ] Daily limit enforced.
- [ ] No eligible payout account / hold active → rejected server-side.
- [ ] Pending earnings never withdrawable.
- [ ] Two simultaneous requests (fire in parallel) → only one succeeds; balance never negative.
- [ ] Double-click / repeated idempotency key → one withdrawal only.
- [ ] Browser-supplied amount/fee tampering has no effect beyond the validated amount.

**Transfer**
- [ ] Success path: pending → processing → successful (via webhook).
- [ ] Failed webhook → failed + funds released once.
- [ ] Reversed webhook (after success) → reversed + funds released once.
- [ ] Duplicate webhook delivery → no double release.
- [ ] Failed then reversed for same transfer → one release only.
- [ ] Invalid signature → 401, nothing changes.
- [ ] Unknown reference webhook → ignored safely.
- [ ] Amount mismatch in webhook → no money change, owner alerted.
- [ ] Initiation timeout (simulate) → stays pending, reconciliation verifies and either adopts result or retries with the **same** reference.
- [ ] Insufficient Paystack balance (simulate 4xx) → behaviour per W5.
- [ ] `otp` response (simulate) → owner alerted, not finalised.
- [ ] Approval URL approves matching transfer; rejects mismatched amount/recipient.
- [ ] Reconciliation settles a processing withdrawal with no webhook.

**Authorisation**
- [ ] Unauthenticated and non-Sharer users rejected.
- [ ] Users cannot view or affect another user's withdrawals.
- [ ] CSRF enforced.

**Regression**
- [ ] DVA wallet funding (`charge.success`) still processed by the shared webhook.
- [ ] Flutterwave join checkout.
- [ ] Joiner wallet, purchases, My Subs.
- [ ] 30-day earnings release unchanged.
- [ ] Settings payout account flow unchanged.

Test mode passing does not prove live readiness (Part 1).

---

## PART 15 — ACCEPTANCE CRITERIA

- Only available earnings can be withdrawn; pending earnings never can.
- Reservation is atomic and race-safe; balances never go negative.
- Every withdrawal has one permanent reference; no retry ever uses a new one.
- Success is only recorded from a verified webhook or Verify Transfer result.
- Failed, reversed and rejected withdrawals return funds exactly once.
- Webhooks are signature-verified and idempotent, on the existing endpoint.
- Reconciliation resolves withdrawals without webhooks.
- Payout account backend is shared with Settings; the Withdraw window only adds screens.
- First-time users can add a bank account and set a PIN inside the Withdraw window.
- Every withdrawal requires a correct PIN; PIN lockout and reset work as specified.
- Security cooldowns and the payout-change hold are enforced by the server.
- Large withdrawals wait for admin approval.
- UI shows available vs pending clearly, review before confirm, and full history.
- All Part 14 tests pass.
- Final report lists every Paystack dashboard step still required.

---

## PART 16 — IMPLEMENTATION STAGES

### Stage 1 — Inspection (no file changes)
Everything in Part 3.

### Stage 2 — Findings report (no file changes)
1. Wallet/ledger model and units.
2. Existing webhook route: path, raw body, signature method, idempotency.
3. Existing Paystack helper and calls.
4. The implemented Settings payout-account code: which services/endpoints the Withdraw window can reuse, and any refactor needed to share them.
4a. Whether the withdrawal PIN (Part 4A), security cooldown (Part 4B) and "Confirm it's you" with email codes for Google-only users (Part 4C) already exist from the Settings update.
4b. Whether an admin area and admin role exist (for §5.7 and §4D.5).
4c. Which name fields exist today (signup first/last name, Google profile name, display name), how many existing users have a usable legal name, and whether Settings already implements legal name, name matching, fingerprints and payout review (Part 4D).
5. Job scheduler available for reconciliation.
6. Unresolved Part 0 decisions.
7. Conflicts with this spec or the official docs.
8. Security concerns (e.g. secrets in committed files).

> ### ⛔ STOP — wait for owner answers

### Stage 3 — Implementation plan (no file changes)
Files to create/modify; migrations with full SQL; routes; the webhook changes as a diff; the state-machine function; the reconciliation job; dependencies (ideally none beyond an existing scheduler).

> ### ⛔ STOP — wait for owner approval

### Stage 4 — Database
Approved migrations. Commit.

### Stage 5 — Core services
Withdraw status endpoint, quote calculation, PIN check (reusing the shared PIN service), cooldown and hold checks, reservation transaction, large-withdrawal review, transfer initiation, state machine, release logic. Unit tests for the state machine, release-once rule and PIN lockout. Commit.

### Stage 6 — Webhooks and approval URL
Extend the existing webhook route; add approval endpoint. Signed-payload tests. Commit.

### Stage 7 — Reconciliation job
Scheduled job using the same state machine. Commit.

### Stage 8 — Frontend
Withdraw window (first-time and returning flows, change account, PIN set/enter/reset link, blocked states), earnings balance area, history, admin review page if approved. Commit.

### Stage 9 — Testing
All Part 14 cases, including parallel-request and simulated webhook tests. Commit.

### Stage 10 — Final report
1. Files created and modified.
2. Migrations.
3. SplitRush endpoints added.
4. Paystack endpoints used.
5. Webhook events handled and signature method used.
6. Security protections implemented.
7. Tests run and results (state which were simulated).
8. **Paystack dashboard steps still required:** Manual payouts / balance funding, OTP off, approval URL, live webhook URL, 2FA, IP whitelisting.
9. Live-mode limitations and anything not verifiable in test mode.

Do not report anything as working unless it was implemented and tested.

---

## Appendix — Changes from the original prompt

| # | Change | Reason |
|---|---|---|
| 1 | Added Part 1: Paystack balance funding (Manual payouts / top-ups) | Collections settle to bank by default; transfers draw from the Paystack balance |
| 2 | Added OTP-off requirement and `otp` handling | With OTP on, every automated transfer stalls |
| 3 | Payout account consumed from SETTINGS.md Part 5 only | Prevents a second, weaker payout-account flow without name check, re-auth and hold |
| 4 | STOP gates after findings and plan | Original said "present plan" but not "wait" |
| 5 | Fee bearer decision (W2) and server-calculated quote | Fees and stamp duty must be shown and covered by the balance |
| 6 | Withdrawal limits (W3) | Original had none |
| 7 | Paystack → SplitRush status mapping and state machine | Paystack also returns otp, received, queued, blocked, abandoned |
| 8 | Reconciliation job with Verify Transfer | Webhooks can be delayed or lost |
| 9 | Kobo integers, reference format rules | Prevent rounding bugs and rejected references |
| 10 | Single shared webhook endpoint | Paystack sends all events to one URL per mode |
| 11 | "Successful ≠ instant credit" wording | Matches Paystack's own guidance |
| 12 | Simulated signed webhooks for failure tests | Test transfers succeed immediately |
| 13 | Release-once ledger constraint, idempotency key, one in-flight withdrawal | Makes double credits and double spends structurally impossible |
| 14 | Optional approval URL (W4) | Second check after OTP is turned off |

### Version 1.1 changes

| # | Change | Reason |
|---|---|---|
| 15 | Bank setup inside the Withdraw window (Part 4), sharing the Settings backend | Simpler for users; still one payout-account implementation |
| 16 | Withdrawal PIN required for every withdrawal (Part 4A) | A stolen password alone can't move money |
| 17 | PIN lockout and reset with email code | Stops PIN guessing; reset proves email ownership |
| 18 | Security cooldown after password/email/phone change or PIN reset (Part 4B) | Stops same-day cash-out after account takeover |
| 19 | First payout account has no 48-hour hold (unless a cooldown is active) | New Sharers can withdraw immediately without weakening takeover protection |
| 20 | Large-withdrawal admin review made concrete (§5.7) | Limits loss on big one-off withdrawals |
| 21 | Email on every withdrawal request with "If this wasn't you…" | Owner notices attacks quickly |

### Version 1.2 changes

| # | Change | Reason |
|---|---|---|
| 22 | Added Part 4C "Confirm it's you": password for accounts with a SplitRush password, 6-digit email code for Google-only accounts | Google-only users have no password to type |
| 23 | Email code rules: hashed, 10-minute expiry, single use, 5 attempts, 3 sends/hour, purpose-bound | Prevents code reuse and guessing |
| 24 | Server-side confirmation grant (10 minutes, single use) | Browser can't fake a confirmation |
| 25 | PIN reset steps split by account type | Google-only users reset with email code |
| 26 | Explicit note that PIN, holds, cooldowns and alerts are the main protection for Google-only users | Google login and Gmail inbox are often the same account |

### Version 1.3 changes

| # | Change | Reason |
|---|---|---|
| 27 | Separate locked **legal name** used only for payout name matching (Part 4D) | Matching against an editable display name could be bypassed by an attacker |
| 28 | Legal-name changes need confirmation, are audited, alert the user and start the cooldown (W14) | Stops quiet name changes before adding a fraudulent account |
| 29 | Precise matching rule (two shared words, titles ignored) | Predictable auto-approval and fewer unnecessary reviews |
| 30 | Automatic review flags: mismatch, shared account across users, added during cooldown, business name | Catches common fraud patterns |
| 31 | Account fingerprint (keyed HMAC) to detect the same bank account on multiple users | Detects sharing without storing raw account numbers |
| 32 | Admin **Payout account reviews** screen with approve / reject / request info | Pending-review accounts previously had no way to be resolved |
| 33 | Clear user messages for pending review and rejection, with option to add a different account | Users aren't stuck waiting with no path forward |

# SplitRush — Settings Page Specification

| Field | Value |
|---|---|
| Project | SplitRush |
| Document | `SETTINGS.md` |
| Location | `design/SETTINGS.md` |
| Version | 2.0 (supersedes v1) |
| Feature | User settings and account management |
| Status | MVP implementation specification |
| Design source | `design/DESIGN.md` (colours, typography, spacing, radius, components) |
| Related specs | `design/FOOTER.md` (support, legal and help routes) |
| Stack | Node.js, Express, EJS, HTML, CSS, vanilla JavaScript, PostgreSQL |
| Currency / market | NGN / Nigeria |

---

## How to read this document

- **Part 0** — decisions the owner makes before implementation. The agent must not guess these.
- **Parts 1–2** — rules and inspection.
- **Parts 3–9** — what each Settings section does.
- **Parts 10–13** — UI, backend, database and security requirements.
- **Parts 14–16** — testing, acceptance criteria and implementation stages with mandatory **STOP points**.

### Placeholder convention

- `{{LIKE_THIS}}` = value confirmed in Part 0. Never replace with an invented value.
- **[DECISION Sx]** = use the option the owner chose for decision Sx.
- **[VERIFY]** = check against the actual code before relying on it.
- If a decision is unresolved, **hide or disable the dependent feature** and report it. Never show a control that does nothing.

---

## PART 0 — DECISIONS REQUIRED BEFORE IMPLEMENTATION

The agent reads this table in Stage 1 and lists any blank rows in the Stage 2 report.

| ID | Decision | Options / recommended default | Owner's answer |
|---|---|---|---|
| S1 | **Payout name-match rule** — how closely must the bank's resolved account name match the user's registered name? | **Recommended:** auto-approve if at least two name tokens match (e.g. first + last name, any order, case and punctuation ignored); otherwise status `pending_review` for manual approval. | |
| S2 | **Withdrawal hold after a payout-account change** | **Recommended:** `{{PAYOUT_CHANGE_HOLD_HOURS}}` = 48 hours. Also applies to the first payout account added within 24 hours of a password, email or phone change. | |
| S3 | **Unresolvable banks** — some banks don't support account-name resolution | **A)** Block: "This bank can't be verified automatically. Choose another bank or contact support." **B)** Allow with status `pending_review` for manual approval. Recommended: A for MVP. | |
| S4 | **SMS/WhatsApp OTP provider** — does a working provider exist? | If **no**, phone-number changes are support-assisted for MVP (see §5.2). If **yes**, name it. | |
| S5 | **Paystack customer sync on contact change** | **A)** When email/phone changes, update the Paystack customer record. **B)** Leave Paystack record unchanged; DVA stays linked by `customer_code`. Recommended: B for MVP, and never re-key by email. | |
| S6 | **Meaning of a "Verified" account badge** | **A)** Drop the badge for MVP (show email/phone verification separately). **B)** Define it, e.g. email verified + phone verified + verified payout account. Recommended: A. | |
| S7 | **Username editing** | **A)** Read-only for MVP. **B)** Editable, max once every 30 days. | |
| S8 | **Optional vs mandatory notifications** | Confirm the split in §6.2. | |
| S9 | **Password policy** | **Recommended:** 8–72 characters (bcrypt limit), must differ from current password, reject passwords equal to the user's email or username. | |
| S10 | **Profile picture storage** | Where uploads are stored today (local disk, S3-compatible bucket, Cloudinary, other). If local disk on ephemeral hosting, uploads will be lost on redeploy — decide before building avatars. | |
| S11 | **Messaging between users** | Does in-app messaging exist? If no, remove "message" notifications everywhere. | |
| S12 | **Support email and routes** | Use `{{SUPPORT_EMAIL}}` and routes from `design/FOOTER.md`. Hide any link whose page does not exist yet. | |

---

## PART 1 — OVERVIEW

### 1. Purpose

Build a clean, mobile-first Settings page where SplitRush users (Joiners and Sharers) manage:

1. Profile information
2. Contact details
3. Payout account
4. Notification preferences
5. Security
6. Privacy and support
7. Account actions (sign out, close account)

Settings must stay simple and trustworthy. **Settings is not a second dashboard.** Wallet balances, funding, withdrawals, transaction history and subscription management stay in their existing sections.

### 2. Design direction

The page should feel premium, minimal, trustworthy and easy to scan:

- One scrollable page, sections as cards with a short heading and one-line description.
- Each row shows the current value and a single clear action ("Edit", "Change", "Manage").
- Editing happens in small modals or short dedicated forms, not inline everywhere.
- Plain, reassuring language. No jargon.
- Subtle borders, restrained shadows, generous whitespace. No decorative gradients, illustrations or animations beyond simple transitions.

All colours, fonts, spacing, radius, buttons, inputs, cards, modals and toasts come from `design/DESIGN.md` and existing components. **Do not hardcode colour values.**

---

## PART 2 — RULES AND INSPECTION

### 3. Non-negotiable rules

- Keep the existing stack: Node.js, Express, EJS, PostgreSQL, HTML, CSS, vanilla JS. No React, Vue or other frameworks.
- Follow existing conventions for routes, controllers, services, queries, validation and responses.
- Do not duplicate tables, routes, auth systems, CSS components, email senders or notification systems.
- Do not change wallet, funding, earnings-release, purchase, subscription or dispute logic. **One exception:** the withdrawal eligibility check may gain a single guard for the payout-change hold (§5.4.5) — propose it in the plan and wait for approval.
- Never put secrets, API keys or credentials in templates, client JS, logs, documentation or committed files. The repository is public.
- If a requirement conflicts with existing code, report the conflict and wait.
- Do not assume a feature is missing because it isn't obvious. Search for it.

### 4. Mandatory inspection (Stage 1, no code changes)

Inspect and report on:

1. Project structure and `design/DESIGN.md`, `design/FOOTER.md`, `CLAUDE.md`.
2. Users table and related tables: display name, username, avatar, email + verification, phone + verification, created date, auth provider(s), password hash, status.
3. Authentication: email/password, Google OAuth (e.g. Passport), session store (e.g. `express-session` + `connect-pg-simple`), how the session links to a user ID.
4. Email service (e.g. Resend), email templates, verification-link implementation.
5. Any SMS/WhatsApp/OTP provider. [DECISION S4]
6. Paystack integration:
   - DVA creation: which customer fields are sent, whether `customer_code` is stored, whether consent is recorded.
   - Transfers: existing use of `/bank`, `/bank/resolve`, `/transferrecipient`, `/transfer`; where `recipient_code` is stored.
   - Where existing bank/payout details are stored.
7. Withdrawal flow: eligibility checks, which payout details it reads.
8. Notification system: in-app records, email triggers, any existing preferences.
9. File uploads: middleware (e.g. multer), storage location, limits. [DECISION S10]
10. Dashboard layout, sidebar, mobile nav, existing settings page (if any), modals, toasts, form components, CSS architecture.
11. CSRF, rate-limiting, validation and audit-log middleware or tables.

---

## PART 3 — SECTION: PROFILE INFORMATION

### 4.1 Avatar

- Show the profile picture, or the user's initials on a neutral background if none.
- Actions: Upload, Change, Remove.
- Accept JPEG, PNG, WebP only. **Check the file's actual content type (magic bytes), not just the extension.**
- Max size: existing upload limit, or 2 MB if none exists.
- Strip EXIF metadata if an existing image library supports it; do not add a heavy dependency just for this.
- Store files using the existing storage approach. [DECISION S10] Store only the file path/URL in PostgreSQL, never the image binary.
- Generate a random filename; never use the uploaded filename.
- Google profile photos: if the avatar URL comes from Google, the user may replace it with an upload. Removing returns to initials.

### 4.2 Display name

- Show current name with an Edit action (modal).
- Validate on server (and client for convenience): trim, collapse repeated spaces, 2–50 characters, letters, spaces, hyphens, apostrophes and full stops; reject empty, all-digit or link-like values.
- Used on public-facing areas (listings, order views).
- Changing the display name **does not** change the payout account name, the Paystack customer record or the DVA account name.

### 4.3 Username [DECISION S7]

- Show the username.
- If read-only (S7 = A): display only, with helper text "Usernames can't be changed yet."
- If editable (S7 = B):
  - 3–20 characters, lowercase letters, digits and underscores, must start with a letter.
  - Case-insensitive uniqueness enforced by a **database unique index** (e.g. on `LOWER(username)`), not just an application check.
  - Reserved names blocked (e.g. admin, support, splitrush, help, settings).
  - "This username is already taken. Please choose another." on conflict.
  - Limit changes to once every 30 days.

### 4.4 Account information (read-only)

- **Member since** — from the real `created_at` column, formatted e.g. "Member since March 2026".
- **Sign-in method** — Email and password / Google / both.
- **Account status** — only shown if not active (e.g. "Restricted — contact support").
- **Verification badge** — [DECISION S6]. If S6 = A, show no overall badge; email and phone each show their own status. Never show a general "Verified" badge just because the email is verified.

---

## PART 4 — SECTION: CONTACT DETAILS

Shown inside or directly below Profile Information. Editing flows are secure and server-driven.

### 5.1 Email address

**Display:** current email + status badge: Verified / Not verified / Change pending.

**Resend verification:** for unverified emails. Rate-limited (§12.4).

**Change email flow:**
1. User enters the new email and their current password (Google-only users: re-authenticate via Google if supported; otherwise support-assisted).
2. Server checks the new email is valid and not used by another account (case-insensitive).
3. Server creates a pending change with a random token (store only its hash), expiring in 24 hours, and emails a verification link to the **new** address.
4. Server emails the **current** address: "A request was made to change your SplitRush email to n***@example.com. If this wasn't you, secure your account and contact support."
5. The current email stays active until the link is clicked.
6. On verification: swap the email in one transaction, mark it verified, clear the pending change, write an audit log, send confirmation to both addresses.
7. Uniqueness is re-checked at swap time.

**Rules:**
- Never change email by editing a form field alone.
- The Paystack customer/DVA stays linked by `customer_code`, not email. [DECISION S5]
- If the email is used as the Google login identity, report how this interacts with OAuth in Stage 2.

### 5.2 Phone / WhatsApp number

**Display:** country code + masked number (e.g. +234 *** *** 4321) + status: Verified / Not verified.

**Change flow depends on [DECISION S4]:**

- **If a working OTP provider exists:**
  1. User enters the new number (E.164 format, Nigerian numbers normalised to +234…).
  2. Server checks it isn't used by another account.
  3. Server sends a 6-digit OTP to the new number. Store only a hash; expires in 10 minutes; max 5 attempts; then a new code is required.
  4. On success: replace the number, mark verified, audit log, notify by email.
- **If no provider exists (MVP default):** show the number and status with "To change your number, contact support" linking to the Contact page. Do not show a form that cannot complete.

**Rules:**
- Never let a verified number be replaced without verification.
- Phone numbers must never appear in public profile pages, listing responses or any API returning other users' data. Visibility follows existing order/access rules only.
- Do not break existing order-related WhatsApp communication that relies on the stored number. [VERIFY]
- Paystack customer record: [DECISION S5].

---

## PART 5 — SECTION: PAYOUT ACCOUNT

### 5.0 Purpose and boundaries

Lets a Sharer manage the Nigerian bank account that receives withdrawals of **available** earnings.

Settings only manages the payout destination. It must not show balances, pending/available earnings, withdrawals or history — those stay in the Wallet section.

Incoming funding (Paystack DVA) and outgoing payouts (Paystack Transfers) are separate processes. The DVA is not a payout account.

### 5.1 Display

If an active payout account exists:

| Field | Example |
|---|---|
| Bank | Access Bank |
| Account number | ******4321 |
| Account name | JOHN DOE (as returned by the bank) |
| Status | Verified / Pending review / Rejected |
| Hold notice (if active) | "Withdrawals to this account are available from 6 Dec 2026, 3:00 pm." |

Action: **Manage payout account**.

### 5.2 Empty state

"You haven't added a payout account yet. Add your bank account to withdraw your available SplitRush earnings."

Button: **Add bank account**.

### 5.3 Add / change flow

**Step 1 — Bank and account number**
- Bank: searchable dropdown from Paystack's bank list (`GET https://api.paystack.co/bank?country=nigeria&currency=NGN`), fetched **server-side** and cached (e.g. 24 hours). Never call Paystack from the browser.
- Account number: exactly 10 digits (NUBAN).

**Step 2 — Resolve account name**
- Server calls `GET https://api.paystack.co/bank/resolve?account_number=…&bank_code=…` with the secret key.
- If resolution fails or the bank doesn't support it → [DECISION S3].
- The user **cannot type or edit** the account name.

**Step 3 — Name check** [DECISION S1]
- Normalise both names: uppercase, remove punctuation, split into tokens.
- Compare the resolved name with the user's registered name (and display name if your rules allow).
- Match → status `verified`.
- No match → status `pending_review`; show: "The account name doesn't match the name on your SplitRush account. Our team will review it before withdrawals can be made." Never auto-verify a mismatch.

**Step 4 — Confirm with password**
- Show bank, masked number and resolved name. User confirms by entering their current password (Google-only users: re-authenticate via Google if supported; otherwise support-assisted for changes).

**Step 5 — Create Paystack transfer recipient**
- Server calls `POST https://api.paystack.co/transferrecipient` with `type: "nuban"`, the resolved name, account number, bank code and `currency: "NGN"`.
- Store the returned `recipient_code`. Withdrawals must use this code. [VERIFY how the existing withdrawal flow identifies the recipient and adapt only via the approved guard.]
- Only after the recipient is created: deactivate the previous payout account (keep it for history, `is_active = false`) and activate the new one in **one database transaction**.

**Step 6 — Hold, notify, audit**
- Set `withdrawals_enabled_at = NOW() + {{PAYOUT_CHANGE_HOLD_HOURS}}` [DECISION S2]. Applies to changes, and to a first account added within 24 hours of a password/email/phone change.
- Email the user's current verified email: "Your SplitRush payout account was changed to Access Bank ******4321. Withdrawals to this account will be available from [time]. If this wasn't you, contact support immediately."
- Create an in-app security notification.
- Write an audit log entry (no full account number).

### 5.4 Rules

1. All payout endpoints require authentication; the user ID comes from the session only.
2. One active payout account per user, enforced by a partial unique index.
3. Store only what is needed: `recipient_code`, bank code/name, last 4 digits, resolved name. If the full account number must be kept, encrypt it at rest with a key from environment variables. [Report the choice in Stage 3.]
4. Responses to the browser only ever contain the masked number.
5. **Hold enforcement is in the backend:** the withdrawal eligibility check must reject withdrawals when `withdrawals_enabled_at > NOW()` or status is not `verified`. This is the single permitted guard in withdrawal logic (§3).
6. Rate limits per §12.4.
7. Do not delete Paystack recipients automatically unless the existing integration already does; local deactivation is enough for MVP.

---

## PART 6 — SECTION: NOTIFICATIONS

### 6.1 Email preference

One switch:

**Email reminders and updates**
"Get optional emails such as subscription reminders. Important emails about payments, purchases and account security are always sent."

Default: on.

### 6.2 Mandatory vs optional [DECISION S8]

| Event | In-app | Email | Can user turn off email? |
|---|---|---|---|
| Purchase confirmed (Joiner) / new order (Sharer) | Always | Always | No |
| Wallet funding received | Always | Always | No |
| Withdrawal status (processing, successful, failed, reversed) | Always | Always | No |
| Dispute opened / updated / resolved | Always | Always | No |
| Security alerts (password, email, phone, payout account changes, sign-out-all) | Always | Always | No |
| Subscription access reminder | Always | Optional | Yes |
| Subscription expiry reminder | Always | Optional | Yes |
| New message [only if S11 = messaging exists] | Always | Optional | Yes |

- In-app notifications always work regardless of email preference.
- The preference is checked in the **existing** email-sending path for optional events only. No second email system.

### 6.3 WhatsApp

- No automated WhatsApp notifications unless a working WhatsApp Business API integration exists.
- No WhatsApp toggle in MVP if there is no integration.
- Direct Sharer–Joiner WhatsApp contact (if part of access delivery) is unaffected.

### 6.4 Persistence

- Stored in PostgreSQL; reuse an existing preferences structure if present.
- Loaded on page open; saved via authenticated request; validated as a boolean on the server; persists across sessions.

---

## PART 7 — SECTION: SECURITY

### 7.1 Sign-in method (read-only)

Show: Email and password / Google / both. No tokens, IDs or provider data.

### 7.2 Change password (email/password accounts only)

Fields: current password, new password, confirm new password.

- Verify current password against the stored hash using the existing hashing library.
- Enforce password policy [DECISION S9] on the server.
- New and confirm must match; new must differ from current.
- Hash with the existing implementation; never store or log plaintext; never return hashes.
- On success: regenerate the current session ID, **sign out all other sessions** (§7.4), email a security alert, write an audit log, show "Your password has been changed."
- Wrong current password: "The current password you entered is incorrect." Rate-limited.

### 7.3 Google-only accounts

Show: "Your account signs in with Google. Manage your password in your Google account." No password form.

Adding a local password to a Google account is out of scope for MVP.

### 7.4 Sign out of all other devices

- Button: **Sign out of other devices**, with a confirmation modal.
- Deletes every session for the user except the current one, using the existing session store.
  - With `connect-pg-simple`, sessions are rows in a `session` table with the user ID inside the JSON `sess` column. Report in Stage 2 how the user ID is stored there and propose a reliable query or an indexed `user_id` column. [VERIFY]
- Sends a security email and in-app notification; writes an audit log.
- If the store cannot reliably revoke sessions, report it and **do not show the button** until it works.

---

## PART 8 — SECTION: PRIVACY & SUPPORT

### 8.1 Privacy information (read-only text)

- Your email address is never shown publicly.
- Your phone/WhatsApp number is never shown publicly. It's only shared where needed to deliver a subscription you're part of. [VERIFY against actual access rules]
- Your display name and avatar appear on your listings and orders.
- Your bank details are never shown to other users.

No public/private profile toggle in MVP.

### 8.2 Help & support links

Use the routes defined in `design/FOOTER.md`. Render only links whose pages exist. [DECISION S12]

- Help Centre → `/help`
- Contact support → `/contact`
- Report a problem → `/report-problem` (or existing dispute route)
- Terms of Service → `/terms`
- Privacy Policy → `/privacy`
- Refund & Cancellation Policy → `/refund-policy`

---

## PART 9 — SECTION: ACCOUNT ACTIONS

### 9.1 Sign out

Use the existing logout route (POST with CSRF if that's the existing pattern). Redirect to the existing login or landing page.

### 9.2 Close account (support-assisted)

No self-service deletion in MVP.

Show:

"To close your SplitRush account, contact support. If you have active subscriptions, pending earnings, a wallet balance, pending withdrawals or open disputes, these must be settled before your account can be closed. Some records are kept after closure for legal and accounting reasons."

Button: **Contact support to close account** → `/contact` (pre-select a category such as "Account and security" if supported).

Never delete financial, order or dispute records. Unspent Joiner balances on closure follow the rule chosen in `design/FOOTER.md` decision D3.

---

## PART 10 — USER INTERFACE

### 10.1 Page structure

```
Settings
├── Profile           (avatar, display name, username, member since, sign-in method)
├── Contact details   (email, phone)
├── Payout account    (Sharers; shown to all users with explanation if not yet a Sharer)
├── Notifications
├── Security          (password or Google notice, sign out of other devices)
├── Privacy & support
└── Account actions   (sign out, close account)
```

- Desktop: existing dashboard layout and sidebar; content column max-width about 720px.
- Optional: a small "On this page" anchor list at the top on desktop. No tabs.
- Mobile: single column, full-width cards, existing mobile navigation, rows at least 48px tall, inputs at least 16px font (prevents iOS zoom), modals become full-screen sheets on small screens, no horizontal scroll at 320px.

### 10.2 Editing pattern

| Item | Interaction |
|---|---|
| Avatar, display name, username | Edit profile modal |
| Email | Change email modal (new email + password) |
| Phone | Change phone modal with OTP step, or "contact support" [S4] |
| Payout account | Multi-step modal or short dedicated page (bank → resolve → confirm) |
| Notifications | Inline switch, saves immediately with toast |
| Password | Short form in a modal or dedicated page |
| Sign out of other devices | Confirmation modal |

Every form has Save and Cancel, a loading state that disables the submit button (prevents double submission), success and error feedback using existing toast/alert components. No `alert()`/`confirm()`.

### 10.3 States

Each section handles loading, empty, success and error states. Never show sample data as real data. Never hardcode names, emails, balances or bank details.

### 10.4 Accessibility

- Every input has a visible label; errors are linked with `aria-describedby`.
- Switches use a real checkbox or `role="switch"` with `aria-checked`.
- Modals trap focus, close with Esc, return focus to the trigger.
- Visible focus states using `design/DESIGN.md` variables.
- Status badges use text as well as colour.

### 10.5 Copy (messages)

| Situation | Message |
|---|---|
| Profile saved | "Your profile has been updated." |
| Verification email sent | "We've sent a verification link to your new email address. Your current email stays active until you confirm." |
| Wrong current password | "The current password you entered is incorrect." |
| Username taken | "This username is already taken. Please choose another." |
| Bank resolution failed | "We couldn't verify this bank account. Check the bank and account number and try again." |
| Name mismatch | "The account name doesn't match the name on your SplitRush account. Our team will review it before withdrawals can be made." |
| Payout saved | "Your payout account has been updated. Withdrawals to this account will be available from [time]." |
| Signed out elsewhere | "You've been signed out of all other devices." |
| Generic error | "Something went wrong. Please try again." |
| Rate limited | "Too many attempts. Please wait a few minutes and try again." |

---

## PART 11 — BACKEND

### 11.1 Structure

Follow existing separation (routes → controllers → services → queries). Don't create layers the project doesn't use.

### 11.2 Authentication and authorisation

- Every Settings route requires authentication (existing middleware).
- The user ID always comes from the server-side session. **Never accept a user ID, payout account ID or session ID from the request as proof of ownership.**
- Queries for user-owned rows always include `WHERE user_id = $sessionUserId`.

### 11.3 Suggested routes

Adapt to existing naming and response conventions; don't duplicate existing endpoints.

| Method | Route | Purpose |
|---|---|---|
| GET | `/settings` | Render page |
| POST | `/settings/profile` | Update display name (and username if S7 = B) |
| POST | `/settings/profile/avatar` | Upload avatar |
| POST | `/settings/profile/avatar/remove` | Remove avatar |
| POST | `/settings/email/resend-verification` | Resend verification |
| POST | `/settings/email/change` | Start email change |
| GET | `/settings/email/verify/:token` | Complete email change |
| POST | `/settings/phone/change` | Start phone change (S4) |
| POST | `/settings/phone/verify` | Submit OTP (S4) |
| GET | `/settings/payout-account/banks` | Cached bank list |
| POST | `/settings/payout-account/resolve` | Resolve account name |
| POST | `/settings/payout-account` | Confirm, create recipient, save |
| POST | `/settings/notifications` | Update preference |
| POST | `/settings/password` | Change password |
| POST | `/settings/sessions/revoke-others` | Sign out other devices |

All state-changing routes: POST (or existing method convention), CSRF-protected, validated, rate-limited.

### 11.4 Paystack calls

- Server-side only, using `process.env.PAYSTACK_SECRET_KEY`.
- Reuse the existing Paystack client/helper if one exists.
- Timeouts and error handling: never pass Paystack error bodies straight to the browser.
- Amounts are not involved in Settings; no money moves here.

---

## PART 12 — DATABASE AND SECURITY

### 12.1 Reuse first

Before any migration, report whether these already exist: display name, username, avatar, email + verified flag, phone + verified flag, created_at, auth provider, password hash, payout details, recipient code, notification preferences, audit logs, pending verification tokens, session-to-user mapping.

### 12.2 Possible additions (only if missing; propose in Stage 3)

```sql
-- Payout accounts (only if no existing payout storage)
CREATE TABLE payout_accounts (
  id                      BIGSERIAL PRIMARY KEY,
  user_id                 BIGINT NOT NULL REFERENCES users(id),
  bank_code               VARCHAR(20)  NOT NULL,
  bank_name               VARCHAR(100) NOT NULL,
  account_last4           CHAR(4)      NOT NULL,
  account_number_enc      TEXT         NULL,       -- only if full number must be kept; encrypted
  account_name            VARCHAR(150) NOT NULL,   -- as resolved by the bank
  recipient_code          VARCHAR(50)  NOT NULL,
  status                  VARCHAR(20)  NOT NULL
                          CHECK (status IN ('verified','pending_review','rejected')),
  is_active               BOOLEAN      NOT NULL DEFAULT TRUE,
  withdrawals_enabled_at  TIMESTAMPTZ  NOT NULL,
  created_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX payout_accounts_one_active
  ON payout_accounts (user_id) WHERE is_active;

-- Notification preferences (only if none exist)
CREATE TABLE notification_preferences (
  user_id                       BIGINT PRIMARY KEY REFERENCES users(id),
  optional_emails_enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Pending email/phone changes (only if no verification-token table exists)
CREATE TABLE pending_contact_changes (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES users(id),
  kind          VARCHAR(10) NOT NULL CHECK (kind IN ('email','phone')),
  new_value     VARCHAR(255) NOT NULL,
  token_hash    VARCHAR(128) NOT NULL,
  attempts      SMALLINT NOT NULL DEFAULT 0,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Audit log (only if none exists)
CREATE TABLE audit_logs (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NULL REFERENCES users(id),
  action      VARCHAR(60) NOT NULL,     -- e.g. 'payout_account.changed'
  metadata    JSONB NOT NULL DEFAULT '{}',
  ip_address  INET NULL,
  user_agent  TEXT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX audit_logs_user_idx ON audit_logs (user_id, created_at DESC);
```

Adapt types and references to the real schema. Migrations follow the project's existing migration tool and are applied only after plan approval.

### 12.3 Never store or log

Passwords, OTPs, raw verification tokens, full bank account numbers (unencrypted), Paystack secret keys, session IDs, authentication tokens.

Audit log examples of allowed metadata: `{ "bank_name": "Access Bank", "last4": "4321", "status": "verified" }`.

### 12.4 Rate limits (defaults; adapt to existing limiter)

| Action | Limit |
|---|---|
| Resend verification email | 3 per hour per user |
| Start email change | 3 per hour per user |
| Phone OTP send | 3 per hour per user; 5 verification attempts per code |
| Bank resolve | 10 per hour per user |
| Save payout account | 3 per day per user |
| Change password (wrong current password) | 5 per 15 minutes per user |
| Profile/avatar updates | 20 per hour per user |
| Sign out other devices | 5 per hour per user |

### 12.5 Security checklist

1. Authentication on every Settings route.
2. Ownership from session only (no IDOR).
3. CSRF on every state-changing request.
4. Server-side validation on every input.
5. Rate limiting per §12.4.
6. Existing password hashing; session ID regenerated after password change.
7. OTPs and tokens hashed, short-lived, attempt-limited, single-use.
8. Uploads: content-type sniffing, size limit, random names, not executable, served safely.
9. Parameterised SQL only.
10. Audit logs for: email change, phone change, password change, payout account add/change, sign-out-all.
11. Security emails go to the existing verified email before/at the time of sensitive changes.
12. Errors never expose stack traces, SQL or provider responses.
13. Sensitive data masked in every response; nothing sensitive in logs.

---

## PART 13 — NOT IN THE MVP

- Browser push notifications.
- More than one optional email switch.
- Marketing preferences.
- Date of birth, BVN or ID collection in Settings.
- Currency or country settings.
- Public/private profile toggles.
- Multi-tab settings navigation.
- Self-service account deletion.
- Automated WhatsApp notifications without a working provider.
- Adding a password to Google-only accounts.
- Wallet balances, withdrawals, funding or history in Settings.
- Subscription management in Settings.
- Any second authentication, email or notification system.

---

## PART 14 — TESTING

### Profile
- [ ] View profile; update display name; invalid names rejected.
- [ ] Upload JPEG/PNG/WebP; reject other types (including renamed files); reject oversized files.
- [ ] Remove avatar shows initials.
- [ ] Username uniqueness enforced by the database (if editable).
- [ ] Changes persist after sign-out/sign-in.

### Contact
- [ ] Email status badges correct for verified/unverified/pending.
- [ ] Email change keeps old email until verification; alert sent to old email; duplicate emails rejected; expired/used tokens rejected.
- [ ] Phone change requires OTP (or shows support route if S4 = no provider).
- [ ] Phone numbers absent from public pages and listing responses.

### Payout account
- [ ] Bank list loads from server cache; no Paystack calls from the browser.
- [ ] Valid account resolves; invalid account rejected; user cannot edit the account name.
- [ ] Matching name → verified; mismatched name → pending review.
- [ ] Unresolvable bank handled per S3.
- [ ] Password confirmation required.
- [ ] `recipient_code` stored; old account deactivated in the same transaction.
- [ ] Withdrawal blocked during hold and when status ≠ verified (backend test, not UI).
- [ ] Security email + in-app notification + audit log created.
- [ ] Only masked number in responses; another user cannot read or change the account.
- [ ] Existing withdrawals still work for users whose accounts are verified and outside the hold.

### Notifications
- [ ] Preference loads, saves and persists.
- [ ] Optional emails stop when off; mandatory emails still send; in-app notifications unaffected.

### Security
- [ ] Unauthenticated access to every Settings route is rejected.
- [ ] Changing IDs in requests cannot affect another user.
- [ ] Missing/invalid CSRF token rejected.
- [ ] Password change needs correct current password; other sessions signed out; current session continues with a new ID.
- [ ] Google-only users see no password form.
- [ ] Sign out of other devices actually ends them (test with two browsers).
- [ ] Rate limits trigger.
- [ ] No sensitive data in responses or logs.

### Regression
- [ ] Registration, login, Google sign-in
- [ ] Paystack DVA wallet funding
- [ ] Flutterwave join checkout
- [ ] Joiner and Sharer wallets, pending earnings, withdrawals
- [ ] Subscription purchases, My Subs, dashboards
- [ ] Existing notifications and emails

Test with: a Joiner-only account, a Sharer account, an email/password account and a Google account.

---

## PART 15 — ACCEPTANCE CRITERIA

Complete when:

- Settings follows `design/DESIGN.md` and works on mobile and desktop.
- All sections in §10.1 exist, with unresolved-decision features hidden rather than broken.
- Profile, contact, payout, notification and security changes persist and are validated server-side.
- Email and phone statuses are accurate; contact changes require verification.
- Payout accounts are bank-resolved, name-checked, confirmed with re-authentication, linked to a Paystack `recipient_code`, held for {{PAYOUT_CHANGE_HOLD_HOURS}} hours after change and audit-logged.
- The hold is enforced by the backend withdrawal check.
- Notification preferences only affect optional emails.
- Password management matches the sign-in method; sign-out-all actually revokes sessions.
- Support and legal links work; account closure is support-assisted.
- No duplicate wallet, auth, email or notification systems were created.
- All regression tests pass.

---

## PART 16 — IMPLEMENTATION STAGES

### Stage 1 — Inspection (no file changes)
Everything in §4 (Part 2).

### Stage 2 — Findings report (no file changes)
Report:
1. Existing user schema and auth implementation.
2. Session store and how sessions map to users.
3. Existing Paystack customer/DVA/transfer implementation and where bank details and recipient codes live.
4. Existing withdrawal eligibility logic.
5. Notification, email, OTP and upload infrastructure.
6. Reusable CSS/components.
7. Unresolved Part 0 decisions.
8. Conflicts between this spec and the code.
9. Security concerns found (e.g. secrets in committed files).

> ### ⛔ STOP — wait for owner answers

### Stage 3 — Implementation plan (no file changes)
Files to create/modify, migrations (with SQL), routes, reused services, the exact withdrawal-guard change (§5.4.5), dependencies (ideally none), security measures.

> ### ⛔ STOP — wait for owner approval

### Stage 4 — Database
Write and run approved migrations. Commit.

### Stage 5 — Backend
Routes, controllers, services, validation, Paystack calls, audit logs, rate limits, withdrawal guard. Add or run backend tests. Commit.

### Stage 6 — Frontend
EJS sections, modals, client JS, CSS using existing components and `design/DESIGN.md`. Commit.

### Stage 7 — Integration
Wire forms to endpoints; loading/empty/error states; toasts. Commit.

### Stage 8 — Testing
Run all Part 14 checks. Fix issues. Commit.

### Stage 9 — Final report
1. Summary of what was built.
2. Files created.
3. Files modified.
4. Migrations added.
5. Routes added.
6. Security measures implemented.
7. Tests run and results.
8. Features hidden or incomplete, and why.
9. Manual configuration needed (environment variables, Paystack dashboard settings, support processes for pending-review payout accounts).

Do not report a feature as working unless it has been implemented and tested.

---

## Final instruction

Build only what a reliable MVP needs. Security, consistency, maintainability and a smooth mobile experience come before extra features.

---

## Appendix — Changes from v1

| # | Change | Reason |
|---|---|---|
| 1 | Payout name-match check with manual review on mismatch (S1) | Stops a hijacked account redirecting earnings to an attacker's bank |
| 2 | Mandatory payout-change hold with default and backend enforcement (S2) | v1 only said "consider" a hold |
| 3 | Paystack transfer recipient created and `recipient_code` stored | Paystack Transfers send to a recipient code; old codes must not be reused |
| 4 | Unresolvable-bank handling (S3) | Not all banks support account resolution |
| 5 | DVA stays linked by `customer_code`; contact-change sync decision (S5) | Avoid breaking wallet funding when email/phone change |
| 6 | Phone change is support-assisted if no OTP provider (S4) | v1 required OTP but banned unbuilt integrations |
| 7 | Messaging notifications conditional (S11) | Don't assume messaging exists |
| 8 | Explicit mandatory vs optional notification table (S8) | v1 never said which emails users can switch off |
| 9 | "Verified" badge decision (S6) | v1 left the meaning undefined |
| 10 | STOP gates after findings and plan | No approval point before code or migrations in v1 |
| 11 | Stage order: database → backend → frontend | UI was built before endpoints existed in v1 |
| 12 | Removed hardcoded colour; `design/DESIGN.md` only | Single source of design truth |
| 13 | Removed competitor references; described qualities instead | The agent can't see those products |
| 14 | Fixed section structure and numbering | v1 said five sections but listed six |
| 15 | Upload storage decision (S10) | Local uploads vanish on ephemeral hosting |
| 16 | Concrete rate limits, password policy, token/OTP rules, SQL sketches, security emails to old address | Turned "consider" items into testable requirements |

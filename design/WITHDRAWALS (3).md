# SplitRush — Sharer Withdrawals Specification (Manual Payouts)

| Field | Value |
|---|---|
| Project | SplitRush |
| Document | `WITHDRAWALS.md` |
| Location | `design/WITHDRAWALS.md` |
| Version | 2.0 — **manual payouts** (replaces v1.3 automated Paystack Transfers) |
| Archive | Keep v1.3 as `design/archive/WITHDRAWALS_AUTOMATED_v1.3.md` for a future automation phase. Do not implement it now. |
| Design source | `design/DESIGN.md` + the owner's mockups (wallet page, add-account modals, saved accounts) |
| Related | `design/SETTINGS.md` (already implemented), `design/PAYSTACK_REFERENCE.md` §3 (bank list and account-name lookup only) |
| Stack | Node.js, Express, EJS, HTML, CSS, vanilla JavaScript, PostgreSQL |
| Currency | NGN only |

---

## 1. Summary

Sharers add **one** bank account in their own name. They request withdrawals from their **available** balance. The owner pays each request **manually** from the business bank account, then clicks **Approve** in admin with the bank transfer reference. The withdrawal becomes **Completed**.

**Paystack is used only to list banks and look up the account name.** No Paystack transfers, transfer recipients, webhooks for transfers, approval URL or OTP settings.

---

## 2. Decisions (owner fills in before build)

| ID | Decision | Recommended | Owner's answer |
|---|---|---|---|
| M1 | Payout time promised to users | "within 2 business days" (only promise what you can meet) | `{{PAYOUT_TIME_TEXT}}` |
| M2 | Minimum withdrawal | ₦1,000 | `{{MIN_WITHDRAWAL_NGN}}` |
| M3 | Maximum per request / per day | ₦500,000 / ₦500,000 | `{{MAX_WITHDRAWAL_NGN}}` / `{{DAILY_LIMIT_NGN}}` |
| M4 | Bank transfer fee | **A)** SplitRush absorbs it. **B)** Fixed fee deducted from the Sharer's amount, shown before confirming. | |
| M5 | Withdrawal PIN on requests | Keep (already built in Settings) | |
| M6 | Wait before a new bank account can be used | 24 hours for **every** new account (first or replacement) | `{{NEW_ACCOUNT_WAIT_HOURS}}` |

---

## 3. Rules for the agent

1. Keep the existing stack. No React or other frameworks. Follow `design/DESIGN.md` and existing components; no hardcoded colours.
2. **Remove or disable** any automated payout code: Paystack `/transfer` calls, transfer webhooks handling, approval URL, reconciliation jobs for transfers. Report exactly what exists before removing. **Do not touch** DVA wallet funding or its `charge.success` webhook.
3. Reuse what Settings already built: legal name, name matching, review flags, account fingerprint, "Confirm it's you" (email code), withdrawal PIN, security cooldown, audit log. Do not duplicate them.
4. Paystack transfer recipient creation is **not needed**. If existing code creates recipients when an account is added, it may stay (harmless) but nothing may depend on it. Report what exists.
5. Money is stored in **kobo as integers**. Never trust amounts or balances from the browser.
6. Do not change earnings calculation, pending → available release, purchases or disputes.
7. Never put secrets in any file; the repo is public.
8. If code and this spec conflict, report and wait.

---

## 4. Wallet page (Sharer)

### 4.1 Balance card

- **Available balance:** large, e.g. `₦6,900.00`.
- Line under it: `+ ₦2,000.00 pending` with an info tooltip. **Always naira; never `$`.**
- **Withdraw** button:
  - Enabled only if: an **active** bank account exists, available ≥ minimum (M2), no security cooldown, PIN not locked.
  - When disabled, show the reason under the button (e.g. "Add a bank account to withdraw", "Your new bank account will be usable from 7 Dec, 3:00 pm", "Minimum withdrawal is ₦1,000").
- Link: **View my shared plans**.

### 4.2 Name notice (shown when no bank account exists)

> "Your bank account must be in the same name as your SplitRush account. Learn more in our help article."

(Not "match exactly" — names in a different order are accepted.)

### 4.3 Balance breakdown

| Label | Tooltip text |
|---|---|
| Pending | "Earnings from active subscriptions. They become available after the subscription ends and the dispute window closes." |
| Frozen | "Money set aside for withdrawals you've requested, or held during a dispute." |
| Deductions | "Refunds or adjustments taken from your earnings." |
| Available | "Money you can withdraw now." |

All values come from the server. Amounts formatted `₦6,900.00`.

### 4.4 Recent withdrawals

Rows: date · bank (e.g. "Opay ******6256") · status badge · amount (`−₦9,000.00`). Link: **View my withdrawals** (full history page, same columns plus reference shown after completion).

Status badges (text + colour, never colour alone):

| Status | Badge | Meaning to user |
|---|---|---|
| `requested` | Requested | Waiting to be paid |
| `completed` | Completed | Paid to your bank |
| `rejected` | Rejected | Not paid; money returned to your available balance (reason shown) |

### 4.5 Withdrawal method card

- No account: "You haven't set up any withdrawal methods yet." + **Add a method**.
- Active account: bank icon, "Opay account ending in 6256", "Iroegbu Ejike Israel", "Active since 9 Dec 2026". Action: **Change**.
- Pending account: grey icon, "Usable from 7 Dec, 3:00 pm" or "Under review".

---

## 5. Adding or changing a bank account

One active account per Sharer. Adding a new one **replaces** the old one once the new one becomes usable.

### Modal 1 — Info

**Title:** New bank accounts are usable after 24 hours
**Text:** "To keep your money safe, any new bank account you add can be used for withdrawals 24 hours after you add it."
**Button:** Proceed

### Modal 2 — Confirm it's you

**Title:** Confirm it's you
**Text:** "We sent a 6-digit code to j***@gmail.com. Enter it below."
- Code field (`inputmode="numeric"`, 6 digits).
- **Resend** link (disabled for 60 seconds after each send; max 3 sends per hour).
- **Next**.

Uses the existing "Confirm it's you" service (email code for everyone in this flow is fine; users with a password may use password instead if that's how Settings already works). Code: hashed, 10-minute expiry, single use, 5 wrong tries.

### Modal 3 — Enter your bank details

**Title:** Enter your bank details
- **Bank:** searchable dropdown from the server's cached Paystack bank list.
- **Account number:** 10 digits, `inputmode="numeric"`, `maxlength="10"`.
- When 10 digits are entered and a bank is chosen, the server looks up the name and shows it in a highlighted box: **"Account name: Iroegbu Ejike Israel"**.
- The name cannot be typed or edited.
- If lookup fails: "We couldn't verify this account. Check the bank and account number."
- **Submit** enabled only after a successful lookup.

### Server checks on Submit

1. Valid "Confirm it's you" grant for `payout_account`.
2. Re-resolve the account name on the server (never trust the name from the browser).
3. Name match against **legal name** (existing rule: two shared words, any order, titles ignored).
4. Existing review flags (mismatch, same account on another user, added during cooldown, business name).
5. Save as a new payout account:
   - Match and no flags → status `verified`, `usable_from = NOW() + {{NEW_ACCOUNT_WAIT_HOURS}}`.
   - Otherwise → `pending_review`.
6. Old account stays active until the new one becomes usable (and, if under review, until approved).
7. Security email: "A new bank account (Opay ******6256) was added to your SplitRush account. It can be used from [time]. If this wasn't you, contact support now."
8. Audit log.

### Modal 4 — Result

- Verified: **Bank details added!** "You'll be able to use this account from Sun 7 Dec, 3:00 pm." **Continue**
- Under review: **We're checking this account.** "The name on this account doesn't match your SplitRush account. We'll review it and email you." **Continue**

### Switch-over

A scheduled check (or check on read) makes the new account `active` when `usable_from <= NOW()` and status is `verified`; the previous account becomes inactive (kept for history).

---

## 6. Saved accounts (Settings)

**Title:** Saved account
**Text:** "This is the bank account we pay your withdrawals into."

- Active account card: bank name, account name, **masked number `******8999`**.
- Pending card (if any) with label **"Usable from [date, time]"** or **"Under review"**.
- Rejected card (if just rejected): "Not approved: [reason]".
- Button: **Change bank account** (runs §5).

Never show full account numbers to users.

---

## 7. Requesting a withdrawal

### Screen A — Amount

**Title:** Withdraw
- "Available: ₦6,900.00"
- Amount field (whole naira, numeric keyboard), optional **Max** button.
- Paying to: "Opay ******6256 · Iroegbu Ejike Israel"
- Inline errors: below minimum, above available, above per-request or daily limit.
- **Continue**

### Screen B — Review and confirm

- Amount: ₦5,000.00
- Fee: ₦0.00 (or per M4)
- You'll receive: ₦5,000.00
- To: Opay ******6256 · Iroegbu Ejike Israel
- "Withdrawals are paid {{PAYOUT_TIME_TEXT}}."
- **Withdrawal PIN** field (M5).
- **Confirm withdrawal** (disables on click).

### Screen C — Request sent

**Title:** Request sent
**Text:** "Your withdrawal of ₦5,000.00 has been sent for payment. We'll email you when it's paid. Withdrawals are paid {{PAYOUT_TIME_TEXT}}."
**Button:** Done

### Server on Confirm (one database transaction)

1. Authenticated Sharer; user ID from session only.
2. Rate limit; idempotency key (UUID from the review screen) — a repeat returns the same request.
3. PIN correct and not locked (existing PIN service; wrong PIN counts toward lockout).
4. No security cooldown.
5. Active, verified account with `usable_from <= NOW()`.
6. Amount: whole naira → kobo; within M2/M3 limits.
7. `SELECT … FOR UPDATE` the Sharer's wallet row; check available ≥ amount.
8. Only one `requested` withdrawal at a time per Sharer (unique partial index).
9. Insert withdrawal (`requested`), with a **snapshot** of bank name, bank code, account name, last 4 and the payout account ID.
10. Move the amount from **available** to **frozen** with a ledger entry `withdrawal_hold`.
11. Status history row; audit log.
12. After commit: email the Sharer ("Withdrawal of ₦5,000.00 requested… If this wasn't you, contact support now.") and notify the owner.

---

## 8. Admin: Withdrawals

Admin-only page `/admin/withdrawals` (existing admin area and role check; CSRF on actions; 2FA on admin login strongly recommended).

### 8.1 List

Tabs: **Requested** (oldest first) · **Completed** · **Rejected**.

Each request shows:
- Date requested, Sharer display name, legal name, masked email
- Amount to pay (after fee per M4)
- Bank name, **full account number**, bank-verified account name — read-only, each with a **Copy** button
- Account added date (flag if added in the last 7 days)
- Security changes in the last 7 days (flag)

### 8.2 Export

**Download CSV** of all `requested` withdrawals: reference, name, bank, bank code, account number, amount. For bank bulk-transfer uploads. Every export is audit-logged.

### 8.3 Approve (after paying)

The owner pays from the business bank, then clicks **Approve** on the request.

- Required field: **Bank transfer reference** (or session ID) from the bank app.
- Optional: note.
- Confirmation dialog: "Confirm you have paid ₦5,000.00 to Opay ******6256 (Iroegbu Ejike Israel)?"
- Server (one transaction, row locked):
  - Only if status is `requested` (a second click does nothing).
  - Status → `completed`; save reference, admin ID, time.
  - Ledger: release from **frozen** as paid out (`withdrawal_paid`); the money leaves the wallet.
  - Status history + audit log.
- Email the Sharer: "₦5,000.00 has been sent to your Opay account ******6256. Reference: …"

### 8.4 Reject

- Required reason (list): "Bank account issue", "Suspected fraud", "Account under review", "Other" + note.
- Server: only if `requested`; status → `rejected`; ledger `withdrawal_release` moves the amount from **frozen** back to **available** (exactly once, unique per withdrawal); history + audit.
- Email the Sharer with the reason: "Your money is back in your available balance."

### 8.5 If a manual transfer bounces after approval

Admin action **Mark as failed** on a completed withdrawal (with reason and the bank's reversal reference): status → `failed`, amount credited back to available once, Sharer emailed. Use only after confirming the money returned to the business account.

### 8.6 Payout account reviews

Keep the existing **Payout account reviews** page from Settings (approve / reject / request info).

---

## 9. Database

Reuse existing tables where possible. Propose changes in the plan.

```sql
-- Withdrawals (adapt existing table if present)
CREATE TABLE withdrawals (
  id                   BIGSERIAL PRIMARY KEY,
  user_id              BIGINT      NOT NULL REFERENCES users(id),
  payout_account_id    BIGINT      NOT NULL REFERENCES payout_accounts(id),
  bank_name            VARCHAR(100) NOT NULL,   -- snapshot
  bank_code            VARCHAR(20)  NOT NULL,   -- snapshot
  account_name         VARCHAR(150) NOT NULL,   -- snapshot
  account_last4        CHAR(4)      NOT NULL,   -- snapshot
  amount_kobo          BIGINT      NOT NULL CHECK (amount_kobo > 0),
  fee_kobo             BIGINT      NOT NULL DEFAULT 0 CHECK (fee_kobo >= 0),
  payout_kobo          BIGINT      NOT NULL CHECK (payout_kobo > 0),
  status               VARCHAR(20) NOT NULL
                       CHECK (status IN ('requested','completed','rejected','failed')),
  idempotency_key      UUID        NOT NULL,
  bank_reference       VARCHAR(100) NULL,
  decided_by           BIGINT      NULL REFERENCES users(id),
  decided_at           TIMESTAMPTZ NULL,
  reason               VARCHAR(100) NULL,
  note                 TEXT        NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, idempotency_key)
);
CREATE UNIQUE INDEX withdrawals_one_requested
  ON withdrawals (user_id) WHERE status = 'requested';

CREATE TABLE withdrawal_status_history (
  id             BIGSERIAL PRIMARY KEY,
  withdrawal_id  BIGINT      NOT NULL REFERENCES withdrawals(id),
  from_status    VARCHAR(20) NULL,
  to_status      VARCHAR(20) NOT NULL,
  changed_by     BIGINT      NULL REFERENCES users(id),
  reason         TEXT        NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- payout_accounts: add if missing
-- usable_from TIMESTAMPTZ NOT NULL   (replaces/aligns with withdrawals_enabled_at)
```

Ledger entries (existing Sharer ledger): `withdrawal_hold` (available → frozen), `withdrawal_paid` (frozen → out), `withdrawal_release` (frozen → available), `withdrawal_failed_return` (→ available). Each unique per withdrawal and type.

The full account number is needed for manual payment: keep it **encrypted at rest** (existing approach), decrypt only for admin views and CSV export.

---

## 10. Security checklist

- Auth on every route; Sharer role for requests; admin role for admin pages.
- User ID from the session only; every query scoped to the user (no IDOR).
- CSRF on all forms.
- Server-side validation; amounts in kobo; balances never from the browser.
- Row lock + one requested withdrawal per Sharer + idempotency key = no double spending.
- Approve/reject only from `requested`; second clicks do nothing.
- PIN on every request; email on every request, approval, rejection and bank change.
- 24-hour wait for any new bank account; existing security cooldown still applies.
- Full account numbers only in admin views and CSV; masked everywhere else.
- Audit log for every admin action and export.
- Rate limits: request 5/hour/user; email code 3/hour; bank lookup 10/hour.

---

## 11. Tests

**Bank account**
- [ ] Info → email code → bank details → name shown → submit → "usable from" message.
- [ ] Name can't be edited; server re-resolves it.
- [ ] Mismatch (e.g. "Johnny Doe" vs "JOHN DOE") → under review; "EJIKE IROEGBU ISRAEL" vs "Iroegbu Ejike Israel" → verified.
- [ ] New account unusable for 24 hours; old one keeps working until switch-over.
- [ ] Saved accounts and wallet show masked numbers only.

**Withdrawal**
- [ ] Withdraw disabled with the right reason when no account, account not yet usable, below minimum, cooldown, or PIN locked.
- [ ] Amount, review (fee, receive, bank, payout time), PIN, request sent.
- [ ] Available decreases and Frozen increases by the amount immediately.
- [ ] Two parallel requests → only one succeeds; double-click → one request.
- [ ] Wrong PIN counts toward lockout.
- [ ] Balance card shows naira only, matching the breakdown.

**Admin**
- [ ] Requested list shows full details with copy buttons; CSV export works and is audit-logged.
- [ ] Approve requires a reference; second approve does nothing; status Completed; Frozen decreases; Sharer emailed.
- [ ] Reject returns money to Available once; Sharer emailed with reason.
- [ ] Mark as failed returns money once.
- [ ] Non-admins can't access admin pages or actions.

**Regression**
- [ ] DVA wallet funding and its webhook still work.
- [ ] Joiner checkout, purchases, My Subs, earnings release unchanged.
- [ ] Settings (legal name, PIN, Confirm it's you, payout reviews) unchanged.

---

## 12. Stages

1. **Inspect (no changes):** existing withdrawal, payout and Paystack transfer code; what to remove; wallet/ledger model (is there a "frozen" concept?); admin area; how payout accounts store full numbers.
2. **Report** findings, conflicts and unanswered decisions M1–M6.
   > ⛔ STOP — wait for owner answers.
3. **Plan:** files to change/remove, migrations with SQL, routes, ledger changes.
   > ⛔ STOP — wait for approval.
4. **Database** → commit.
5. **Remove/disable automated payout code** (keep DVA untouched) → commit.
6. **Backend** (account flow updates, request, admin approve/reject/failed, CSV) → commit.
7. **Frontend** (wallet page, modals, withdraw screens, saved account, admin page) → commit.
8. **Test** everything in §11 → commit.
9. **Report:** files changed and removed, migrations, routes, tests, anything incomplete.

---

## Appendix — Changes from v1.3

| Change | Reason |
|---|---|
| Automated Paystack Transfers removed; manual payment + admin Approve with bank reference | Simpler MVP; owner controls every payout |
| Paystack used only for bank list and name lookup | Free and still prevents paying the wrong person |
| One active bank account; replacement after 24 hours | Clear which account gets paid |
| 24-hour wait for every new account | Owner's choice; simple and safe |
| Statuses: requested / completed / rejected / failed | Fits manual payment |
| Money moved to Frozen at request time | Prevents double requests |
| Balance card fixed to naira and matches the breakdown | Mockup showed `$2 Pending` and mismatched totals |
| Name notice reworded (same name, any order) | "Exactly" would reject valid reordered names |
| Masked account numbers for users; full only for admin | Privacy |
| Added amount, review and request-sent screens | Missing from mockups |
| CSV export for bank bulk uploads | Saves time as volume grows |

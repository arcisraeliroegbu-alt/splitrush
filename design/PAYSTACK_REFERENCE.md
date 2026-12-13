# Paystack Reference for SplitRush Withdrawals

| Field | Value |
|---|---|
| Document | `PAYSTACK_REFERENCE.md` |
| Location | `design/PAYSTACK_REFERENCE.md` |
| Purpose | Offline summary of the Paystack documentation needed by `design/WITHDRAWALS.md`, for coding agents that cannot open paystack.com |
| Compiled | 5 December 2026, from Paystack's official docs and support pages |
| Market | Nigeria (NGN) |

> **How to use this file**
> - Use this file when the official Paystack pages can't be opened.
> - It is a summary written in plain words, not a copy of Paystack's docs.
> - Items marked **[CONFIRM IN TEST MODE]** were not fully documented on the pages read. Confirm them by logging a real test-mode response or webhook before relying on exact field names.
> - If live API behaviour differs from this file, the live API wins. Report the difference.

Source pages (for humans):
- https://paystack.com/docs/v2/disbursements/get-started
- https://paystack.com/docs/v2/disbursements/transfers/verify-account
- https://paystack.com/docs/v2/disbursements/transfers/recipients
- https://paystack.com/docs/v2/disbursements/transfers/single-transfers
- https://paystack.com/docs/v2/disbursements/transfers/how-transfers-work
- https://paystack.com/docs/v2/disbursements/transfers/transfer-approval
- https://paystack.com/docs/v2/developer-tools/integration/webhooks
- https://support.paystack.com/hc/en-us/articles/360013800499 (transfer pricing and limits)
- https://support.paystack.com/hc/en-us/articles/11399428430108-Manual-payouts

---

## 1. Basics

- Base URL: `https://api.paystack.co`
- Auth header on every request: `Authorization: Bearer <SECRET_KEY>` (server-side only).
- `Content-Type: application/json` for POST requests.
- Amounts are in the **smallest currency unit**: kobo for NGN. ₦1,000 = `100000`.
- `response.status` (true/false) is the API call result. The **transfer** result is `response.data.status`. Never confuse the two.
- Only update a transfer's status from `data.status` when the HTTP status code is 200.
- Transfers are only available to **Registered** Paystack businesses.

---

## 2. Money source: the Paystack balance

- Transfers are paid from the **Paystack balance** (`"source": "balance"`).
- By default, Nigerian collections are queued as a payout to the business's **bank account** (next business day), not kept in the Paystack balance.
- **Manual payouts** ("Settled to Balance") keep collections in the Paystack balance. For Nigeria this requires contacting Paystack support, signing consent and having a Manual Payout Account with Paystack's banking partner. When enabled, the Preferences page shows the payout schedule as "Settled to Balance".
- Topping up the Paystack balance is free for Nigeria-based businesses.
- **Check balance:** `GET /balance`.
- Before creating a transfer, Paystack checks the balance covers **amount + fee**. If not, the request fails validation with an error like "Your balance is not enough to fulfil this request".

---

## 3. Banks and account verification

### List banks
- `GET /bank?currency=NGN` (also accepts `country=nigeria`; supports `perPage`, `page`, `use_cursor`).
- Each bank includes at least: `id`, `code`, `name`, `longname`, `active`, `is_deleted`, `country_id`, `pay_with_bank`, `createdAt`.
- Use `code` as `bank_code` everywhere else. Cache the list server-side.

### Resolve account number
- `GET /bank/resolve?account_number=<10 digits>&bank_code=<code>`
- Success returns `data.account_number`, `data.account_name`, `data.bank_id`.
- Free to use.
- **Not every bank supports resolution.** Handle failures (show an error or route to review per your rules).
- Test mode: account number `1000000001`, bank code `057` (Zenith Bank).

---

## 4. Transfer recipients

- `POST /transferrecipient`
- Nigerian bank account body:
  ```json
  {
    "type": "nuban",
    "name": "<resolved account name>",
    "account_number": "<10 digits>",
    "bank_code": "<bank code>",
    "currency": "NGN"
  }
  ```
- Resolve the account first.
- Response `data` includes: `recipient_code` (save this), `active`, `id`, `name`, `type`, `currency`, `is_deleted`, `details` (`account_number`, `account_name`, `bank_code`, `bank_name`), timestamps.
- Transfers use `recipient_code`, not raw bank details.
- Duplicate-recipient behaviour and update/delete endpoints: **[CONFIRM IN TEST MODE / API reference]**. For SplitRush MVP, deactivate locally; don't delete on Paystack.

---

## 5. Initiate a transfer

- `POST /transfer`
  ```json
  {
    "source": "balance",
    "amount": 997500,
    "currency": "NGN",
    "recipient": "RCP_xxxxxxxx",
    "reference": "wd_3f2b9c1e-8a4d-4c7e-9b1a-2d5e6f7a8b9c",
    "reason": "SplitRush earnings withdrawal"
  }
  ```
- A successful request returns a pending (or similar) status, with `data.transfer_code` and `data.reference`. Save `transfer_code`.
- In test mode, transfers complete immediately and usually return `success`.

### Reference rules
- Lowercase letters, digits, `-` and `_` only.
- 16 to 50 characters.
- Paystack recommends a v4 UUID, optionally with a prefix/suffix.
- Must be unique per transfer.
- **Retry a failed or uncertain request with the same reference** to avoid double-paying. A new reference is treated as a brand-new transfer.
- Error "Your reference contains illegal special characters" means the format is wrong.

### Verify / fetch
- `GET /transfer/verify/{reference}` — read `data.status`.
- `GET /transfer/{id_or_code}` — fetch by ID or transfer code.

### Finalize (only if OTP is on)
- If OTP is enabled, the initiate response says "Transfer requires OTP to continue" and `data.status` is `otp`.
- `POST /transfer/finalize_transfer` with `transfer_code` and `otp`.
- SplitRush does **not** use this; OTP must be off (section 7).

### Common errors
| Error | Meaning |
|---|---|
| Your balance is not enough to fulfil this request | Top up / wait for funds |
| Your reference contains illegal special characters | Fix reference format |
| Bank code is invalid | Use codes from `GET /bank` |
| Account closed | Customer should contact their bank |
| Sorry, we can't make the transfer to this recipient at the moment | Customer should contact their bank |

---

## 6. Transfer statuses (`data.status`)

| Status | Meaning | Final? |
|---|---|---|
| `pending` | Being processed (can take long if bank communication is slow) | No |
| `success` | Processed. Note: Paystack says processed doesn't always mean instantly credited by the bank | Yes |
| `failed` | Couldn't be processed (often processor downtime); can retry | Yes |
| `reversed` | Couldn't be completed; amount returned to the Paystack balance; can retry later | Yes |
| `otp` | Waiting for OTP from the business owner | No |
| `abandoned` | OTP not entered within 30 minutes | Yes |
| `received` | Waiting for your approval URL to respond | No |
| `blocked` | Your approval URL didn't respond in time | Yes |
| `rejected` | Your approval URL rejected it | Yes |

- Transfers are queued and sent to the processor in batches. If no definite response arrives, Paystack re-queues; after its retry limit it marks the transfer `failed` and sends `transfer.failed`.
- Don't retry until a transfer has a final status. If you must, reuse the same reference.

---

## 7. Transfer approval and OTP

### Turn OTP off (required for automated withdrawals)
- Dashboard: **Developers → Transfer approvals** → uncheck **"Confirm transfers before sending"**.
- API alternative: Disable OTP (Paystack sends an OTP to the business owner), then Finalize Disable OTP with that code. Re-enable via Enable OTP. **[CONFIRM endpoint paths in API reference if ever needed]**
- Paystack warns that turning OTP off removes the manual check, and recommends strong secret management, access control, audit logging and an approval URL.

### Approval URL (recommended replacement for OTP)
- Set in **Developers → Transfer approvals**: tick the domain (test/live), enter the URL, save.
- Paystack sends a **POST** to your URL with the same payload used to initiate the transfer (includes the `reference`, `amount`, recipient etc.). **[CONFIRM exact body fields IN TEST MODE]**
- No signature is documented for this request. Verify by checking the payload against your own records (reference exists, amount and recipient match, status is pending/processing).
- Respond:
  - **200** → approved; transfer continues (status becomes `pending`).
  - **400** → rejected; status becomes `rejected`.
- Must respond within **a few seconds** (no exact number given). Slow response → `blocked`. Keep it to one fast database lookup; no external calls.
- While Paystack waits for your answer, the transfer status is `received`.

---

## 8. Webhooks

### Delivery
- One webhook URL per mode (test/live), set in the Dashboard (Developers → API configuration). All events (DVA `charge.success`, transfers, etc.) go to the same URL.
- Transfer events: `transfer.success`, `transfer.failed`, `transfer.reversed`.
- Return **200 quickly**, before slow work.
- Retries if your endpoint fails:
  - Live: every 3 minutes for 4 tries, then hourly for up to 72 hours.
  - Test: hourly for 10 hours; 30-second timeout per attempt.
- Paystack may deliver the same event more than once; handlers must ignore duplicates.
- Webhook source IPs (test and live): `52.31.139.75`, `52.49.173.169`, `52.214.14.220`. Optional extra check; signature verification is still required.

### Signature — current method (`Paystack-Signature`)
- Header: `Paystack-Signature`
- Format: `t=<unix seconds>,v1=<key id>:<signature>`
  - Key id starts with `whk_`.
  - Signature is 128-character lowercase hex HMAC-SHA512.
  - During secret rotation there can be **two** `v1` entries; accept if any matches.
- Key: the **webhook signing secret** (starts with `whsec_`). Separate secrets for test and live. Create/rotate in **Developers → API configuration → Webhook signing secret**. Store in environment variables.
- Signed string: `t` + `.` + **raw request body bytes**. HMAC key is the whole `whsec_…` value.
- Steps:
  1. Read the raw body before JSON parsing (e.g. `express.raw({ type: 'application/json' })` on the webhook route).
  2. Parse `t` and every `v1` entry from the header.
  3. Reject if `t` is more than **300 seconds** from server time.
  4. Compute `HMAC_SHA512(whsec, t + "." + rawBody)` as hex.
  5. Compare with each `v1` signature using a constant-time comparison.
  6. No match → **401**. Match → process and return **200**.
- Rotation: the old secret can stay valid for 1, 24, 3 or 7 days (per dashboard options); webhooks carry two `v1` entries meanwhile.
- If a secret leaks: revoke it in the Dashboard; it stops signing within about a minute.

### Signature — older method (`X-Paystack-Signature`), deprecated
- Header: `X-Paystack-Signature`
- Value: hex HMAC-SHA512 of the **raw body**, keyed with your **secret key** (`sk_…`). No timestamp.
- Still sent while your integration has a secret key.
- Keep verifying it until your webhooks carry `Paystack-Signature`. **Don't delete your secret key before then**, or Paystack stops sending webhooks.

### Recommended for SplitRush
1. Generate a webhook signing secret in test mode; add `PAYSTACK_WEBHOOK_SIGNING_SECRET` to `.env` (placeholder only in `.env.example`).
2. Verify `Paystack-Signature` when present.
3. During migration only, fall back to `X-Paystack-Signature` if `Paystack-Signature` is absent. Log which method was used. Remove the fallback once all deliveries carry the new header.
4. Apply the same verification to DVA `charge.success` on the shared route.

### Transfer event payload fields **[CONFIRM IN TEST MODE]**
The webhook page doesn't list the `data` fields for transfer events. Expected (based on the transfer API objects): `data.reference`, `data.transfer_code`, `data.amount` (kobo), `data.currency`, `data.status`, `data.recipient` (object containing `recipient_code` and bank `details`), `data.reason`, `data.failures`/`data.gateway_response`, timestamps.

Before relying on these:
- Log one real test-mode `transfer.success` payload (redact personal data) and adjust field names.
- Match withdrawals by `data.reference`.
- Cross-check `data.amount` and the recipient code against the stored withdrawal.

---

## 9. Fees and limits (Nigeria)

| Item | Value |
|---|---|
| Transfer ≤ ₦5,000 | ₦10 |
| ₦5,001 – ₦50,000 | ₦25 |
| > ₦50,000 | ₦50 |
| Stamp duty | ₦50 on transfers of ₦10,000 and above |
| Minimum transfer | ₦50 |
| Maximum single transfer | ₦10,000,000 |
| Bulk upload file | Max 100 transfers (Nigeria) |
| Daily limit | Not stated by Paystack |

Pricing can change. Confirm current figures in the Paystack dashboard or support page before showing fees to users.

---

## 10. Test mode checklist

- Use `sk_test_…` keys and the **test** webhook signing secret.
- Test account: `1000000001`, bank code `057`.
- Test transfers complete immediately (usually `success` and `transfer.success` right away), so **failed and reversed must be tested with simulated, correctly signed webhook payloads** sent to your local endpoint.
- Test mode passing doesn't prove live eligibility (Registered business, balance funding, OTP off, live webhook URL).

---

## 11. Live-mode setup checklist (owner actions)

- [ ] Paystack business is Registered.
- [ ] Manual payouts ("Settled to Balance") enabled, or a balance top-up process agreed.
- [ ] Transfer OTP turned off (Developers → Transfer approvals).
- [ ] Approval URL set for live (if used).
- [ ] Live webhook URL set (same URL handles DVA and transfers).
- [ ] Live webhook signing secret generated and stored in the server's environment.
- [ ] 2FA enabled on the Paystack dashboard.
- [ ] Optional: IP whitelisting for live API keys once the server IP is fixed.

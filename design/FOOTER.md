# SplitRush — Footer & Website Content Specification

| Field | Value |
|---|---|
| Project | SplitRush |
| Document | `FOOTER.md` |
| Location | `design/FOOTER.md` |
| Version | 2.0 (supersedes v1) |
| Status | MVP design & content specification — **not approved for publication until Part 0 decisions are filled in** |
| Design source | `design/DESIGN.md` (colours, typography, spacing, radius) |
| Currency | Nigerian Naira (NGN, ₦) |
| Primary market | Nigeria |
| Stack | Node.js, Express, EJS, HTML, CSS, vanilla JavaScript, PostgreSQL |

---

## How to read this document

- **Part 0** lists decisions the business owner must make before any page is published. The coding agent must not guess these.
- **Parts 1–2** describe what to build (footer and structure).
- **Parts 3–5** contain the actual page content. Use it as written; adapt wording only where it conflicts with the real implementation.
- **Parts 6–9** cover business rules, compliance, technical requirements and testing.
- **Part 10** defines the implementation stages, including mandatory **STOP points** where the agent waits for owner approval.

### Placeholder convention

Values written as `{{LIKE_THIS}}` are placeholders that must be replaced with confirmed information from Part 0.

- Never replace a placeholder with an invented value.
- If a placeholder is still unresolved at build time, **hide the element that depends on it** (link, line, section) rather than showing the placeholder or a guess.
- Content blocks marked **[DECISION Dx]** must use the option the owner selected for that decision.
- Content blocks marked **[VERIFY]** must be checked against the code before publishing.

---

## PART 0 — DECISIONS REQUIRED BEFORE PUBLICATION

The owner fills in this table. The agent reads it during Stage 1 and reports any blank rows in Stage 2.

| ID | Decision | Options / notes | Owner's answer |
|---|---|---|---|
| D1 | **Legal entity name** — the registered business users contract with | Must match CAC registration and the business name shown on Paystack/Flutterwave. If SplitRush is a trading name of another registered business, state both, e.g. "SplitRush is a product of {{LEGAL_ENTITY_NAME}}". | `{{LEGAL_ENTITY_NAME}}` |
| D2 | **Official support email** | Must be a monitored mailbox on a domain you control (e.g. support@yourdomain). No personal Gmail. | `{{SUPPORT_EMAIL}}` |
| D3 | **Unused Joiner wallet balance** — can Joiners get back money they funded but have not spent? | **A)** Joiners can request withdrawal/refund of unspent balance to their own bank account. **B)** Joiner balance is non-withdrawable and can only be spent on SplitRush (must be stated clearly before funding). **C)** Refund of unspent balance only on account closure. | |
| D4 | **Dispute timing** — when can a Joiner raise a dispute? | **A)** Any time during the active subscription period **and** up to 48 hours after expiry. **B)** Only within 48 hours after expiry (access problems during the period go to support, not disputes). Option A is strongly recommended: a Joiner who loses access on day 2 should not have to wait 28 days. | |
| D5 | **Refund destination** | **A)** Approved refunds are credited to the Joiner's SplitRush wallet. **B)** Returned to the original payment method where the provider supports it. **C)** Joiner chooses. Must match D3. | |
| D6 | **Partial-refund rule for Sharer failure** | Confirm the actual rule, e.g. pro-rata by unused days, reviewed manually. Do not publish a formula until confirmed. | |
| D7 | **Active payment providers** | Confirm in code: Paystack DVA for wallet funding; Flutterwave dynamic account for join checkout; Paystack Transfers for withdrawals. Only providers confirmed here may appear on the site. | |
| D8 | **General location** | e.g. "Lagos, Nigeria" or "Nigeria". No street address unless you want it public. | `{{GENERAL_LOCATION}}` |
| D9 | **Support channels and hours** | Email only / email + contact form / official WhatsApp Business number. Hours only if actually staffed. | |
| D10 | **Platform fee / commission** | Does SplitRush take a fee from Sharers, Joiners or both? If yes, how much and when is it shown? Users must see fees before paying. | |
| D11 | **Minimum age** | 18+ recommended (payments, contracts). Confirm. | `{{MINIMUM_AGE}}` |
| D12 | **Which subscription services may be listed** | Only services whose terms permit sharing outside a single household or account owner's family plan. Owner must confirm the allowed list after legal review (see §17.4). | |

---

## PART 1 — IMPLEMENTATION INSTRUCTIONS

### 1. Objective

Design and implement a professional, responsive footer for SplitRush and the essential informational and legal pages it links to.

The footer and pages must communicate:

1. What SplitRush does.
2. How users take part as **Joiners** and **Sharers**.
3. Where users get help.
4. The rules governing subscription-sharing transactions.
5. How SplitRush handles personal information and payments.

The goal is to build trust **without** unsupported claims or filler content. A smaller number of complete, accurate pages is better than many unfinished ones.

### 2. Mandatory codebase inspection

Before writing any code, inspect and read:

1. The complete project structure.
2. `design/DESIGN.md`.
3. `design/SETTINGS.md`, if it exists.
4. The landing page.
5. The dashboard layout (Joiner and Sharer views).
6. Authentication pages (login, register, Google sign-in if present).
7. Current navigation, header and any existing footer partials (e.g. `views/partials/`).
8. Routes, controllers/handlers, EJS templates, CSS files and middleware.
9. The actual implementation of:
   - Joiner wallet and Sharer wallet.
   - Paystack DVA wallet funding (including how customer details are sent to Paystack and whether consent is recorded).
   - Flutterwave join checkout.
   - Subscription purchase, expiry and the 30-day period.
   - Pending → available earnings release.
   - Withdrawals (Paystack Transfers, account-name resolution).
   - Disputes and refunds.
10. Existing informational or legal pages.
11. Existing email service (e.g. Resend) and whether a support mailbox is configured.
12. Existing rate-limiting, CSRF and validation middleware.

**Do not begin coding before completing the inspection and the Stage 2 report.**

### 3. Non-negotiable rules

- Reuse existing components, partials and styles.
- Do not introduce React or any other frontend framework.
- Keep using EJS, HTML, CSS, JavaScript, Node.js and Express.
- Do not duplicate existing pages or routes.
- Do not create links to pages that do not exist.
- Do not invent company information, email addresses, phone numbers, office addresses or social media accounts.
- Do not display payment, security or trust badges unless verified.
- Do not invent business policies that conflict with backend behaviour.
- Do not change payment, wallet, subscription, earnings or dispute logic as part of this task.
- Never put secret keys, API keys or real credentials in any template, `.env.example`, documentation or committed file. The repository is public.
- If the implementation conflicts with this specification, **report the conflict and wait** — do not silently pick one.

---

## PART 2 — FOOTER DESIGN

### 4. Footer structure

A compact footer with a brand block and five link groups.

#### Brand block (left on desktop, top on mobile)

- SplitRush logo (reuse `views/partials/site-logo.ejs` if suitable).
- One-line description: **"Share subscriptions. Split the cost."**
- Optional short line: "A subscription-sharing marketplace for Nigeria."

#### Group 1 — Explore

| Label | Target |
|---|---|
| How It Works | `/how-it-works` |
| For Joiners | `/how-it-works#joiners` |
| For Sharers | `/how-it-works#sharers` |
| FAQs | `/faqs` |

For Joiners and For Sharers are **anchor links** to sections of the How It Works page. Do not create separate pages for them.

#### Group 2 — Company

| Label | Target |
|---|---|
| About SplitRush | `/about` |
| Contact | `/contact` |

#### Group 3 — Legal

| Label | Target |
|---|---|
| Terms of Service | `/terms` |
| Privacy Policy | `/privacy` |
| Refund & Cancellation Policy | `/refund-policy` |

#### Group 4 — Support

| Label | Target |
|---|---|
| Help Centre | `/help` |
| Report a Problem | `/report-problem` (or the existing dispute/report route) |

There is a single Contact link in Company. Do not add a second "Contact Support" link pointing at the same page.

#### Group 5 — Account (guests only)

| Label | Target |
|---|---|
| Sign In | existing login route |
| Create Account | existing registration route |

- Show Group 5 only to signed-out visitors.
- For signed-in users, either hide Group 5 or replace it with **Dashboard** and **Wallet** links, whichever matches existing navigation conventions.

### 5. Footer bottom bar

Separated from the link groups by a subtle divider. Contains, in this order:

1. **Copyright** — generated dynamically:
   ```ejs
   © <%= new Date().getFullYear() %> SplitRush. All rights reserved.
   ```
2. **Operator line** — only after D1 is confirmed:
   "SplitRush is operated by {{LEGAL_ENTITY_NAME}}."
3. **Payment line** — only for providers confirmed in D7:
   "Payments are processed by Paystack and Flutterwave."
   - Use plain text, not logos, unless the provider's brand guidelines are followed.
   - Do not imply every method is available for every transaction.
4. **Location** — only after D8 is confirmed, e.g. "{{GENERAL_LOCATION}}".

**Never display:** "100% Secure", "Guaranteed Refunds", "Fully Protected Payments", "Government Approved", "Escrow", "Escrow Certified", "Bank-level security", "Licensed by CBN", or any similar claim, unless it has been verified and approved in writing.

### 6. Visual design

Follow `design/DESIGN.md`. Do not introduce a new design system.

#### Desktop (≥ 1024px)

- Brand block on the left (about 30% width).
- Five link groups in a row across the remaining space.
- Bottom bar full width, below a 1px divider using the existing border colour variable.

#### Tablet (640–1023px)

- Brand block full width on top.
- Link groups in a 2- or 3-column grid.

#### Mobile (< 640px)

- Stacked layout.
- Link groups may be collapsible using native `<details>`/`<summary>` (no JS required). Keep Legal and Support expanded or easy to reach.
- No horizontal scrolling.
- Touch targets at least 44×44px.
- Copyright and legal links always reachable.
- Keep vertical spacing tight. The footer must not overwhelm the page.

#### Typography, colour and states

- Existing SplitRush typography and spacing, border and radius variables.
- Group headings: small, semi-bold, normal text colour.
- Links: muted text colour.
- Hover: the brand/accent colour variable defined in `design/DESIGN.md`.
- Focus: visible focus ring using the same variable. Never remove outlines without a replacement.
- Do not hardcode colour values; use the variables from `design/DESIGN.md`.
- Contrast: link text must meet WCAG AA (4.5:1) against the footer background in both light and dark themes, if dark mode exists.

#### Dashboard pages

On authenticated dashboard pages with a sidebar, use a **compact footer variant**: one line with copyright plus Terms, Privacy, Refund Policy, Help and Contact. Do not render the full multi-column footer inside the dashboard.

### 7. Footer markup and accessibility

- Wrap in `<footer role="contentinfo">`.
- Each link group is a `<nav aria-label="…">` with a heading and an unordered list.
- Build the footer as a single shared partial, e.g. `views/partials/site-footer.ejs`, with a compact variant controlled by a local variable such as `<%- include('partials/site-footer', { variant: 'compact' }) %>`.
- Pass the authentication state from the existing middleware (e.g. `res.locals.user`); do not query the database from the partial.

### 8. Link behaviour

- Every link must resolve to a working route that returns HTTP 200.
- Adapt route names to existing conventions; do not create duplicates.
- **If a page is not implemented, do not render its link.** Use a simple config list in one place (e.g. `config/footerLinks.js`) so links can be switched on as pages go live.
- External links (if any) open in the same tab unless they leave the site, in which case use `rel="noopener noreferrer"`.

---

## PART 3 — PAGE CONTENT

All informational pages share one layout (see §18). Use the content below as the foundation. Do not replace it with generic placeholder text.

---

### 9. HOW IT WORKS

**Route:** `/how-it-works`
**Meta title:** How SplitRush Works — Share Subscriptions, Split the Cost
**Meta description:** Learn how to join shared subscriptions as a Joiner or share your available seats as a Sharer on SplitRush.

#### Hero

**Headline:** Share subscriptions. Split the cost. Save more.

**Supporting text:** Why pay the full price alone? SplitRush connects people who have available subscription seats with people looking for a more affordable way to enjoy their favourite services.

**Primary CTA:** Explore Subscriptions → existing explore/marketplace route
**Secondary CTA:** Become a Sharer → existing create-listing route (or registration for guests)

#### Section 1 — How SplitRush works

**Headline:** A simpler way to share subscriptions.

**Supporting text:** SplitRush helps you discover available subscription seats, join existing plans and share the cost with other people.

**Step 1 — Explore available subscriptions**
Browse the marketplace to find subscriptions with open seats. Compare prices, plan details and how access is delivered before you decide.

**Step 2 — Choose an offer**
Pick an offer that suits you. Review the listing details:
- Subscription name
- Seats available
- Price
- Subscription duration
- How access is delivered
- Any extra conditions set by the Sharer

**Step 3 — Pay**
Choose one of the payment options shown at checkout. Depending on the offer, you can pay from your SplitRush wallet or with another available payment option. Check the order summary before you confirm.

**Step 4 — Receive access**
Once your payment is confirmed and your order is processed, follow the access instructions in your account. Depending on the listing, access may come as an invitation, an email invite or another method described in the listing.

**Step 5 — Enjoy your subscription**
Use the subscription according to the listing's conditions and the subscription provider's own terms.

#### Section 2 — For Joiners

**Anchor:** `id="joiners"`

**Headline:** Enjoy more without paying the full price alone.

**Description:** As a Joiner, you find available seats on subscriptions you want and pay a share of the cost instead of the full price.

**What you can do:**
- Browse and compare subscription offers.
- Pay using the options available at checkout.
- Fund your Joiner wallet by bank transfer to your personal funding account.
- Track your active subscriptions in My Subs.
- Get notified about orders and upcoming expiry.
- Find your access instructions in your account.

**CTA:** Explore Subscriptions

#### Section 3 — For Sharers

**Anchor:** `id="sharers"`

**Headline:** Have an available subscription seat? Share it.

**Description:** If you own an eligible subscription with spare seats, you can list them on SplitRush and let others share the cost.

**What you can do:**
- Create subscription offers.
- Set your price within SplitRush's pricing rules.
- Manage your available seats.
- Track your orders.
- Monitor pending and available earnings.
- Withdraw available earnings to your verified bank account.

**Important — how earnings work:**
Money from a successful order is not withdrawable straight away. Your earnings stay **pending** during the subscription period and become **available** once SplitRush's release conditions are met — normally after the 30-day period ends with no open dispute.

**Only list subscriptions you are allowed to share.** Many providers restrict sharing outside a household or family plan. You are responsible for following your provider's terms. [DECISION D12]

**CTA:** Start Sharing

#### Section 4 — Payments and earnings

**Headline:** Know where your money stands.

**Description:** SplitRush gives Joiners and Sharers separate wallets so you can see every platform transaction clearly.

| Term | What it means |
|---|---|
| **Wallet funding** | Money you add to your Joiner wallet, usually by bank transfer to your personal SplitRush funding account. |
| **Pending earnings** | A Sharer's earnings from orders that are still within the subscription period or awaiting release. Not withdrawable yet. |
| **Available earnings** | Earnings that have met the release conditions and can be withdrawn. |
| **Withdrawals** | Transfers of available earnings to your verified bank account. |

Pending earnings are never shown as withdrawable money. Release follows the subscription and dispute rules in the Refund & Cancellation Policy.

**CTA:** Learn more in the FAQs → `/faqs#wallet-and-payments`
For signed-in users, also show: Go to my wallet → existing wallet route.

#### Section 5 — Know what you're joining

**Headline:** Know what you're joining.

Before you pay, check:
- The listing details.
- How access will be delivered.
- The subscription duration.
- The cancellation rules.
- The [Refund & Cancellation Policy](/refund-policy).

If something goes wrong, contact SplitRush support or raise a dispute within the dispute window. [DECISION D4]

**CTA:** Read our policies → `/refund-policy`

---

### 10. ABOUT SPLITRUSH

**Route:** `/about`
**Meta title:** About SplitRush
**Meta description:** SplitRush is a subscription-sharing marketplace that helps people in Nigeria share the cost of eligible subscriptions.

Avoid exaggerated claims, invented company history, team size, user numbers or market statistics.

#### Hero

**Headline:** Making subscriptions more affordable through sharing.

**Supporting text:** SplitRush is a subscription-sharing marketplace that connects people who have available subscription seats with people who want to share the cost.

#### Section 1 — Why SplitRush exists

Subscriptions are part of everyday digital life, from productivity and creative tools to entertainment. Paying for each one on your own adds up quickly.

SplitRush is built on a simple idea: where a subscription provider allows shared plans and someone has an eligible spare seat, there should be a simple, transparent way to share the cost.

#### Section 2 — What we do

SplitRush connects:

- **Joiners** — people looking for an available seat at a shared cost.
- **Sharers** — people with eligible spare seats they want to make available.

The platform lets users discover offers, pay, track orders and earnings, and get help when something goes wrong.

#### Section 3 — Our approach

- **Affordability** — shared costs instead of full price.
- **Transparency** — clear listing details and prices before you pay.
- **Clear records** — every wallet transaction, order and withdrawal is recorded in your account.
- **Accountability** — rules for Sharers and Joiners, and a dispute process.
- **Support** — a clear way to contact us.

#### Section 4 — Our commitment

We want every user to understand what they are paying for, what is expected of them and how to get help. We keep improving SplitRush based on how people use it.

#### Section 5 — Operator (show only after D1 is confirmed)

SplitRush is operated by {{LEGAL_ENTITY_NAME}}, {{GENERAL_LOCATION}}.

#### Call to action

**Headline:** Ready to share smarter?
**Text:** Find an available subscription or start sharing your eligible seats.
**Buttons:** Explore Subscriptions · Become a Sharer

---

### 11. FAQs

**Route:** `/faqs`
**Meta title:** SplitRush FAQs
**Meta description:** Answers to common questions about joining and sharing subscriptions, wallets, earnings, withdrawals, refunds and disputes on SplitRush.

Use grouped accordions (`<details>`/`<summary>`), each category with an `id` for deep links (e.g. `/faqs#wallet-and-payments`). Do not answer questions about features that do not exist; remove those questions instead.

#### Category A — General (`id="general"`)

**1. What is SplitRush?**
SplitRush is a subscription-sharing marketplace. It connects people who have spare seats on eligible subscriptions with people who want to share the cost.

**2. How does it work?**
Joiners pick an offer, review its conditions, pay, then follow the access instructions. Sharers list their spare seats, deliver access and manage orders and earnings from their account.

**3. Is SplitRush a subscription provider?**
No. SplitRush is a marketplace. The subscriptions themselves are provided by their own companies, and SplitRush is not affiliated with or endorsed by them unless stated.

**4. Can I be both a Joiner and a Sharer?**
Yes. One account can join offers and list seats, as long as you follow the platform rules. Your Joiner and Sharer balances are kept in separate wallets.

**5. Does SplitRush charge a fee?** [DECISION D10]
*Write the answer only after D10 is confirmed. State who pays, how much and where it is shown before payment. If there is no fee, say so.*

#### Category B — Joining subscriptions (`id="joining"`)

**6. How do I join a subscription?**
Browse the available offers, choose one, review the details and complete checkout. After your order is processed, follow the access instructions in My Subs.

**7. How can I pay?**
You can use the payment options shown at checkout. Depending on the offer, these may include your SplitRush wallet or a bank-transfer payment option. Always check the options on the checkout screen.

**8. How do I fund my wallet?**
Your account comes with a personal bank account number for funding your Joiner wallet. Transfer money to it from any bank app, and your wallet is credited once the transfer is confirmed. [VERIFY: confirm in code that wallet funding uses a Paystack dedicated virtual account and credits on the `charge.success` webhook.]

**9. Why do you ask for my name and phone number to create a funding account?**
Our payment partner needs your name, email and phone number to create a bank account number in your name. We only create it with your consent. See the [Privacy Policy](/privacy#payment-information). [VERIFY: confirm consent is requested and recorded before the account is created.]

**10. I transferred money but my wallet hasn't updated. What should I do?**
Bank transfers are usually confirmed within minutes but can take longer when banks are slow. Check your wallet transactions first. If the money left your bank but your wallet is not credited after a reasonable time, contact support with your bank's transaction reference or session ID. Never share your password, PIN or OTP.

**11. When will I get access to my subscription?**
Access is delivered according to the method in the listing. Check My Subs for your order status and instructions.

**12. Can I get back money in my Joiner wallet that I haven't spent?** [DECISION D3]
- *If D3 = A:* Yes. You can request a withdrawal of your unspent Joiner balance to a bank account in your name from your wallet page.
- *If D3 = B:* No. Joiner wallet funds can only be used to pay for subscriptions on SplitRush. Only fund the amount you plan to use.
- *If D3 = C:* Unspent Joiner balances are refunded to a bank account in your name when you close your account, after any open orders and disputes are settled.

**13. Can I cancel an active subscription?**
You can stop using it, but cancelling during an active subscription period does not automatically entitle you to a refund. Read the [Refund & Cancellation Policy](/refund-policy) before you buy.

**14. What if I can't access the subscription?**
Check your access instructions first and make sure you used the right account or email. If it still doesn't work, contact the Sharer (if messaging is available), then [report the problem](/report-problem) with your order reference and a clear description.

#### Category C — Sharing subscriptions (`id="sharing"`)

**15. How do I become a Sharer?**
Sign in, go to the create-listing section and submit an offer for an eligible subscription. Give accurate details about your seats and how access is delivered.

**16. Which subscriptions can I list?** [DECISION D12]
Only subscriptions whose provider allows the seat to be shared in the way you are offering it. You are responsible for following your provider's terms. SplitRush may remove listings that break provider rules or these policies.

**17. Can I set my own price?**
Yes, within SplitRush's pricing rules. The platform limits how high a listing price can be relative to the original subscription price.

**18. When will I receive my earnings?**
A successful order first appears as **pending earnings**. Under the current model, earnings stay pending until the 30-day subscription period ends. Once release conditions are met and there is no open dispute or hold, they become **available** and can be withdrawn.

**19. Can I withdraw pending earnings?**
No. Only available earnings can be withdrawn.

**20. How do withdrawals work?**
Request a withdrawal of your available earnings to a bank account in your name. We confirm the account name with your bank before sending money. Withdrawals are usually processed quickly but can be delayed by bank downtime or security checks. [VERIFY: confirm account-name resolution and the payout provider in code.]

**21. What happens if I can't provide access for the full period?**
The Joiner may be entitled to a refund or adjustment for the unfulfilled part of the period, handled under the [Refund & Cancellation Policy](/refund-policy). This can reduce your earnings for that order.

#### Category D — Wallet and payments (`id="wallet-and-payments"`)

**22. What is my SplitRush wallet?**
Your wallet records your platform transactions. Joiner and Sharer activity are kept in separate wallets, so funding money and earnings are never mixed.

**23. What's the difference between pending and available earnings?**
Pending earnings come from orders that haven't met the release conditions yet. Available earnings have met them and can be withdrawn.

**24. Why hasn't my withdrawal arrived?**
Check its status in your wallet. "Processing" means it was sent to the bank and is awaiting confirmation. Bank or network delays can slow it down. If it was marked failed or reversed, the amount is returned to your available balance. Contact support if it remains unresolved.

#### Category E — Disputes and refunds (`id="disputes-and-refunds"`)

**25. What if a Sharer doesn't provide the promised access?**
Report it through [Report a Problem](/report-problem) with your order details and any evidence, such as screenshots.

**26. When can I raise a dispute?** [DECISION D4]
- *If D4 = A:* You can raise a dispute at any time during your active subscription period and up to **48 hours after it expires**. The deadline is based on the expiry time recorded on your order.
- *If D4 = B:* Disputes can be raised within **48 hours after the subscription expires**, based on the expiry time recorded on your order. If you have an access problem during the subscription, contact support straight away.

**27. Are all purchases refundable?**
No. Refunds depend on what happened and are decided under the [Refund & Cancellation Policy](/refund-policy). Cancelling voluntarily during an active period does not automatically qualify for a refund.

**28. How are partial refunds worked out?** [DECISION D6]
If a Sharer fails to provide access for the full period, any refund or adjustment reflects the part of the period that was not provided, subject to review. *Publish a formula only after D6 is confirmed.*

**29. Where do refunds go?** [DECISION D5]
*Write after D5 is confirmed.*

#### Category F — Account and security (`id="account-and-security"`)

**30. How do I change my password?**
Go to Settings → Change Password. If you signed up with Google, your sign-in is managed through your Google account. [VERIFY]

**31. How do I change my email or phone number?**
Use the verification process in Settings. If that option isn't available yet, contact support. [VERIFY]

**32. How do I contact SplitRush?**
Use the [Contact page](/contact) or email {{SUPPORT_EMAIL}}.

**33. Will SplitRush ever ask for my password or OTP?**
No. SplitRush staff will never ask for your password, PIN or OTP. Don't share them with anyone, including people claiming to be from SplitRush.

---

### 12. CONTACT

**Route:** `/contact`
**Meta title:** Contact SplitRush
**Meta description:** Get help with subscriptions, payments, wallets, withdrawals or your SplitRush account.

Show only channels confirmed in D2 and D9.

#### Hero

**Headline:** We're here to help.

**Supporting text:** Questions about a subscription, payment, wallet transaction or your account? Get in touch with the SplitRush support team.

#### Before you write

Short callout linking to the [Help Centre](/help) and [FAQs](/faqs). For order or transaction problems, signed-in users should use [Report a Problem](/report-problem) so the report is linked to their account.

#### Contact options

- **Email:** {{SUPPORT_EMAIL}} (render only when D2 is set).
- **Contact form** (below).
- **Official WhatsApp Business** — only if D9 confirms one exists. Never publish a personal phone number.

#### Contact form

| # | Field | Rules |
|---|---|---|
| 1 | Full name | Required, 2–100 characters |
| 2 | Email address | Required, valid format; pre-filled for signed-in users |
| 3 | Category | Required, from the list below |
| 4 | Subject | Required, 3–150 characters |
| 5 | Message | Required, 20–3,000 characters |
| 6 | Order or transaction reference | Optional, 4–60 characters, letters/digits/`-`/`_` only |

**Categories:** General enquiry · Subscription access · Payment issue · Wallet funding · Withdrawal · Refund request · Dispute · Account and security · Other

**Under the form:** "Never include your password, PIN, OTP or full card details in a message."

#### Form requirements

- Validate every field on the server (client-side validation is optional extra).
- CSRF protection using the existing middleware.
- Rate limiting (e.g. 5 submissions per IP per hour).
- Spam protection: hidden honeypot field plus minimum time-to-submit. No third-party CAPTCHA unless one is already used.
- Store submissions using existing architecture; if none exists, add a `contact_messages` table (see §19) and/or send to {{SUPPORT_EMAIL}} using the existing email service (e.g. Resend).
- Escape all user input when rendering anywhere, including admin views and emails.
- Submissions must never be visible to other users.

**Success message:** "Your message has been sent. Our support team will review it and reply by email."

Do not promise a response time unless a real service commitment exists.

#### Location and hours

- Show {{GENERAL_LOCATION}} only if D8 is confirmed. No street address.
- Show support hours only if D9 confirms they are actually staffed.

---

## PART 4 — LEGAL PAGES

> **IMPORTANT — WORKING DRAFTS**
> The Terms of Service, Privacy Policy and Refund & Cancellation Policy below are product-specific drafts. They must be reviewed and approved by a qualified Nigerian lawyer before being treated as final.
> Do not invent registrations, licences, regulatory approvals, addresses or certifications.
> Each legal page shows a **Last updated** date set to the real publication date.
> Until legal approval is recorded, render a small notice at the top of each legal page in non-production environments only: "Draft — pending legal review."

---

### 13. TERMS OF SERVICE

**Route:** `/terms`
**Page title:** Terms of Service
**Last updated:** {{PUBLICATION_DATE}}

#### 1. Introduction

Welcome to SplitRush. These Terms of Service ("Terms") govern your access to and use of the SplitRush website and platform.

SplitRush is operated by {{LEGAL_ENTITY_NAME}} ("SplitRush", "we", "us"). [DECISION D1]

By creating an account, accessing the marketplace or using any SplitRush service, you agree to these Terms, our [Privacy Policy](/privacy) and our [Refund & Cancellation Policy](/refund-policy). If you do not agree, do not use the platform.

#### 2. About SplitRush

SplitRush runs a marketplace that connects users who have eligible subscription seats ("Sharers") with users who want to use those seats and share the cost ("Joiners").

SplitRush provides functionality for:
- Discovering subscription offers.
- Listing eligible subscription seats.
- Processing supported payments.
- Managing subscription-sharing orders.
- Managing wallet transactions and withdrawals.
- Order records, notifications and support.

SplitRush does not own, operate or provide the underlying third-party subscription services. A listing on SplitRush does not mean SplitRush is affiliated with, sponsored by or endorsed by the subscription provider.

#### 3. Eligibility and accounts

To use SplitRush you must:
- Be at least {{MINIMUM_AGE}} years old. [DECISION D11]
- Provide accurate registration information and keep it up to date.
- Keep your login credentials confidential.
- Use the platform lawfully.
- Not create accounts for fraudulent or abusive purposes, or hold more than one account to get around restrictions.

You are responsible for activity on your account, subject to applicable law and SplitRush's own security obligations. Tell us immediately if you suspect unauthorised access.

SplitRush may restrict accounts where there is reasonable evidence of fraud, abuse, impersonation or breach of these Terms.

#### 4. User roles

**Joiners must:**
- Review listing information before paying.
- Pay the displayed price.
- Follow the access instructions.
- Respect the subscription provider's terms.
- Not resell, transfer or redistribute access or credentials.
- Report problems promptly through the support or dispute channels.

**Sharers must:**
- Have genuine authority to offer the subscription access they list.
- Only list subscriptions whose provider permits the type of sharing offered. [DECISION D12]
- Provide accurate listing details.
- Make sure listed seats are genuinely available.
- Follow SplitRush's pricing rules.
- Deliver the promised access and maintain it for the full agreed period.
- Respond to order issues in good time.

#### 5. Listings

Listing information must be accurate and may include: subscription name, available seats, price, duration, access delivery method and additional conditions.

SplitRush may remove or restrict listings that are misleading, unavailable, fraudulent, in breach of a provider's terms or otherwise prohibited.

Sharer prices must comply with SplitRush's configured pricing rules, including the maximum price relative to the original subscription price.

#### 6. Fees [DECISION D10]

*State any platform fee, who pays it and when it is shown. Fees must be displayed before a user confirms payment. If there is no fee, state that SplitRush does not currently charge a platform fee and will give notice before introducing one.*

#### 7. Payments

You may pay using the options available at checkout, which may include your SplitRush wallet and supported payment providers.

A payment is only complete once SplitRush has verified it server-side with the payment provider and processed the order. A payment screen, bank debit alert or screenshot alone does not confirm that payment was received by SplitRush.

Payment providers process payments under their own terms. SplitRush does not store full card details.

#### 8. Wallets, funding and earnings

SplitRush provides wallet functionality for platform transactions. Joiner and Sharer balances are held in separate wallets.

**Wallet funding.** Joiners may fund their Joiner wallet by bank transfer to a personal funding account created for them through our payment partner. This account is only created with the user's consent, using the details described in the [Privacy Policy](/privacy). The wallet is credited after the transfer is confirmed by the payment partner.

**Unspent Joiner balance.** [DECISION D3 — insert the chosen rule here.]

**Sharer earnings.** Under the current earnings model:
- Earnings from an order are recorded as pending.
- The standard subscription period is 30 days.
- Pending earnings cannot be withdrawn.
- Earnings become available once the period ends and release conditions are met.
- Open disputes, refunds, payment reversals or security reviews may delay or reduce release.

Wallet balances are records of amounts owed between users and SplitRush on the platform. They are not bank deposits and do not earn interest. [VERIFY with legal adviser — see §17.]

#### 9. Withdrawals

Available Sharer earnings may be withdrawn to a bank account in the account holder's name. SplitRush confirms the account name with the bank before paying.

You must provide accurate payout details. SplitRush is not responsible for losses caused by incorrect details you provide.

Withdrawals may be delayed, held for review or declined where there are legitimate security, fraud, payment or dispute concerns. Where a withdrawal fails or is reversed by the bank, the amount is returned to your available balance.

#### 10. Cancellations and refunds

Cancellations and refunds are governed by the [Refund & Cancellation Policy](/refund-policy). In summary:
- Voluntary cancellation by a Joiner during an active period does not automatically qualify for a refund.
- If a Sharer fails to provide the agreed period, the Joiner may receive a refund or adjustment for the unfulfilled part.
- Refund requests are reviewed on the facts and evidence.

#### 11. Disputes [DECISION D4]

Report access and fulfilment problems promptly. Disputes may be raised {{DISPUTE_WINDOW_TEXT}}, measured against the subscription expiry time recorded on the order.

Disputes are assessed using order records, access information, communications and evidence from both parties. A Sharer's pending earnings for the order may stay on hold while a dispute is open.

The dispute process does not remove any rights you have under applicable Nigerian law, including consumer protection law.

#### 12. Prohibited activities

You must not:
- Create fraudulent or misleading listings.
- List subscriptions you have no right to share.
- Sell seats that are unavailable.
- Manipulate transaction records or attempt unauthorised wallet credits.
- Use another person's payment details or bank account without authorisation.
- Get around platform pricing or payment rules, including arranging payment outside SplitRush for an order started on SplitRush.
- Abuse the refund or dispute process.
- Access another user's account without permission.
- Upload malicious content or try to compromise the platform.
- Use SplitRush for money laundering, fraud or any unlawful purpose.

#### 13. Third-party services

Subscriptions on SplitRush are provided by third-party companies under their own terms. You are responsible for complying with those terms. Providers may change their plans, prices or sharing rules at any time, and SplitRush is not responsible for changes they make independently. Where a provider change ends access early, the Refund & Cancellation Policy applies.

#### 14. Account restriction and termination

SplitRush may restrict or suspend an account to investigate fraud, payment irregularities, security breaches, repeated failure to fulfil orders, misuse of the marketplace or breaches of these Terms.

Restrictions will not be used to improperly withhold money that is owed to a user. Balances, open disputes and legal obligations will be handled appropriately on restriction or closure.

You may close your account by contacting support. Open orders, disputes and pending balances must be settled first. Some records are retained after closure as described in the Privacy Policy.

#### 15. Limitation of liability

[LEGAL REVIEW REQUIRED — the lawyer should draft this clause. Do not publish a liability cap or exclusion written by the coding agent.]

#### 16. Changes to these Terms

SplitRush may update these Terms to reflect changes in the platform, the business or the law. Material changes will be communicated by email or an in-app notice before they take effect, and the "Last updated" date will change.

#### 17. Governing law

These Terms are governed by the laws of the Federal Republic of Nigeria. [LEGAL REVIEW REQUIRED — confirm jurisdiction and dispute-resolution wording.]

#### 18. Contact

Questions about these Terms: {{SUPPORT_EMAIL}} or the [Contact page](/contact).

---

### 14. PRIVACY POLICY

**Route:** `/privacy`
**Page title:** Privacy Policy
**Last updated:** {{PUBLICATION_DATE}}

> **Agent instruction:** Before finalising, inspect the database schema, authentication providers (email/password, Google), payment integrations (Paystack, Flutterwave), email service (e.g. Resend), hosting, logging and any analytics. Every item listed below must match what the application actually collects. Remove items that are not collected; add items that are. Do not claim SplitRush does not collect something it does.

#### 1. Introduction

{{LEGAL_ENTITY_NAME}} ("SplitRush") respects your privacy. This Policy explains what personal information we collect when you use SplitRush, why, who we share it with and your rights under the Nigeria Data Protection Act 2023 (NDPA) and other applicable law.

SplitRush is the data controller for the information described here.

#### 2. Information we collect

**Account information**
- Name, username, email address, phone number.
- Profile picture (if provided or imported from Google).
- Account creation date and login records.
- Authentication data: a securely hashed password, or your Google account identifier if you sign in with Google. We never store your password in plain text.

**Wallet funding account information**
- To create your personal funding account, we send your name, email address and phone number to our payment partner (Paystack).
- We store the account number, bank name and related references returned to us.
- We record that you consented, and when.

**Transaction information**
- Wallet funding records, subscription purchases, Sharer earnings and withdrawals.
- Transaction references, amounts, dates and payment status.
- Sender details provided by the bank for incoming transfers (e.g. sender name and bank), as returned by the payment provider.

**Payout information (Sharers)**
- Bank name, account number and the account name confirmed by the bank.

We do not collect or store full payment card numbers or card security codes.

**Subscription and order information**
- Listings, seats, prices, access methods.
- Order details, start and expiry dates, delivery and fulfilment records.

**Communications**
- Contact form messages, problem reports, dispute submissions and attachments.
- Emails we send you (e.g. order, wallet and security notifications) and your replies.

**Technical information** (only what is actually collected)
- IP address, browser and device information.
- Session data and security logs.

#### 3. How we use your information, and our legal basis

| Purpose | Legal basis (NDPA) |
|---|---|
| Create and manage your account; authenticate you | Performance of contract |
| Create your wallet funding account | Consent, and performance of contract |
| Process purchases, wallet funding, earnings and withdrawals | Performance of contract |
| Deliver subscription access information to Joiners and order details to Sharers | Performance of contract |
| Send order, payment, expiry and security notifications | Performance of contract |
| Handle support requests, problem reports and disputes | Performance of contract; legitimate interest |
| Prevent fraud, abuse and unauthorised access | Legitimate interest; legal obligation |
| Keep financial records | Legal obligation |
| Improve the platform | Legitimate interest |

[LEGAL REVIEW REQUIRED — confirm legal bases.]

#### 4. Payment information

SplitRush uses payment providers to process transactions:
- **Paystack** — wallet funding accounts and withdrawals to bank accounts. [VERIFY]
- **Flutterwave** — bank-transfer payment at checkout. [VERIFY]

These providers process your information under their own terms and privacy policies. We receive and store only what we need to verify and record transactions.

#### 5. Who we share information with

We share only what is necessary for each purpose:
- **Payment providers** (Paystack, Flutterwave) — to create funding accounts, process payments and send withdrawals.
- **Email provider** (e.g. Resend) — to send account and transaction emails. [VERIFY]
- **Hosting and infrastructure providers** — to run the platform. [VERIFY which]
- **Google** — if you choose to sign in with Google.
- **Other users** — only what is needed to complete an order. For example, a Sharer may receive the email address a Joiner provides for an invitation.
- **Authorities** — where required by law or a valid legal request.

We never disclose your password or authentication tokens. We do not publicly display bank details, and we do not show your email address or phone number to unrelated users. We do not sell your personal information.

#### 6. International transfers

Some of our providers may process data outside Nigeria. Where this happens, we rely on the safeguards permitted under the NDPA. [LEGAL REVIEW REQUIRED — list providers and locations once confirmed.]

#### 7. Data security

We use reasonable technical and organisational measures, including access controls, password hashing, secure sessions, encrypted connections (HTTPS), parameterised database queries and restricted access to sensitive data.

No online system is completely secure. Protect your login details and contact us immediately if you suspect unauthorised access.

#### 8. Data retention

We keep personal information only as long as needed for the purposes above. In particular:
- Account information: while your account is open, and for a limited period after closure.
- Transaction and financial records: for as long as required by law, even after account closure. [LEGAL REVIEW REQUIRED — confirm period.]
- Support and dispute records: as long as needed to resolve the matter and defend legal claims.

#### 9. Your rights

Under the NDPA you may have the right to:
- Access the personal information we hold about you.
- Correct inaccurate information.
- Request deletion, where the law allows.
- Object to or restrict certain processing.
- Withdraw consent where processing relies on consent (this does not affect processing already done, and may mean we cannot provide a funding account).
- Data portability, where applicable.
- Complain to the Nigeria Data Protection Commission (NDPC).

Send requests to {{SUPPORT_EMAIL}}. We may need to verify your identity first.

#### 10. Cookies and sessions

> **Agent instruction:** List the actual cookies set by the application (name, purpose, duration). Do not mention analytics or advertising cookies unless they are implemented.

SplitRush uses cookies that are necessary to:
- Keep you signed in (session cookie).
- Protect forms against cross-site request forgery (CSRF).
- Remember basic preferences, if implemented.

#### 11. Children

SplitRush is not intended for anyone under {{MINIMUM_AGE}}. We do not knowingly collect information from children.

#### 12. Third-party links

SplitRush may link to external websites, including subscription providers. We are not responsible for their privacy practices.

#### 13. Changes to this Policy

We may update this Policy as SplitRush changes. Material changes will be communicated by email or an in-app notice, and the "Last updated" date will change.

#### 14. Contact

Privacy questions and requests: {{SUPPORT_EMAIL}} or the [Contact page](/contact).

---

### 15. REFUND & CANCELLATION POLICY

**Route:** `/refund-policy`
**Page title:** Refund & Cancellation Policy
**Last updated:** {{PUBLICATION_DATE}}

> **Agent instruction:** This page must match the real backend rules. Do not promise automatic refunds, invent refund calculations or state processing times that are not supported.

#### 1. Introduction

This Policy explains how SplitRush handles cancellations, access problems, incomplete fulfilment, wallet balances and refund requests. Please read it before buying or listing a subscription.

#### 2. Joiner cancellation

Once you have paid for a seat and the subscription period has started, cancelling voluntarily does not automatically entitle you to a refund. The seat and the sharing period have already begun.

Before paying, check the subscription details, access conditions, duration, price and any cancellation conditions in the listing.

#### 3. Unspent Joiner wallet balance [DECISION D3]

*Insert the chosen rule. Example for D3 = A:*
You can request a refund of unspent Joiner wallet funds to a bank account in your name. Funds tied to an open order or dispute cannot be refunded until it is settled. We confirm the account name before sending money.

#### 4. When a Sharer fails to provide access

Sharers must provide access for the full agreed period. If they do not, SplitRush will review the order and decide on a refund or adjustment, considering:
- The agreed subscription duration.
- How long access was actually available.
- The remaining period.
- What went wrong.
- Evidence from both parties.
- Any related dispute.

Where a refund is due, it reflects the part of the agreed period that was not provided. [DECISION D6 — publish the exact method only once confirmed.]

#### 5. Access problems

If you can't access a subscription:
1. Check the delivery instructions in My Subs.
2. Make sure you used the correct account or email for the invitation.
3. Contact the Sharer, if messaging is available.
4. If it's still not resolved, [report the problem](/report-problem).

Include your order reference, the subscription name, a description of the problem and screenshots where helpful. Never include passwords or OTPs.

#### 6. Dispute window [DECISION D4]

- *If D4 = A:* You may raise a dispute at any time during your active subscription and up to **48 hours after it expires**.
- *If D4 = B:* You may raise a dispute within **48 hours after your subscription expires**. Access problems during the subscription should be reported to support straight away.

The deadline is calculated from the expiry time recorded on your order, not from the purchase date or from when you noticed the problem.

Disputes are reviewed using order records, the subscription duration, access delivery information, communications and evidence.

#### 7. Sharer earnings during disputes

Sharer earnings stay pending during the subscription period. Under the current model:
- Pending earnings cannot be withdrawn.
- The normal subscription period is 30 days.
- Earnings are released after the period ends and release conditions are met.
- Open disputes, refunds, payment reversals or security reviews can delay or reduce the release.

This allows fulfilment and dispute questions to be settled before earnings become available.

#### 8. How refunds are paid [DECISION D5]

*Insert the confirmed method, e.g. credited to the Joiner wallet, or returned to a bank account in the Joiner's name.*

We do not promise a specific processing time beyond what our payment providers and processes support.

#### 9. Payment and funding errors

If money left your bank but the payment or wallet funding does not show correctly:
- Check the transaction status in your account.
- Keep your bank's transaction reference or session ID.
- Contact support.
- Don't repeat the payment while the first one is being checked.

We will review our records and the payment provider's confirmation before making any adjustment.

#### 10. Duplicate payments

If you think you paid twice for the same order, contact support with both transaction references. We will review the records before adjusting.

#### 11. Abuse of refunds and disputes

SplitRush may investigate refund requests involving false claims, fabricated evidence, deliberate misuse of the dispute process, or requests made after the agreed service was received. Action may be taken under the [Terms of Service](/terms) and applicable law.

#### 12. Your legal rights

Nothing in this Policy removes rights you have under applicable Nigerian law, including the Federal Competition and Consumer Protection Act. [LEGAL REVIEW REQUIRED]

#### 13. Contact

Refund and cancellation questions: {{SUPPORT_EMAIL}} or the [Contact page](/contact). Include your order reference and a clear explanation.

---

## PART 5 — SUPPORT PAGES

### 16. HELP CENTRE

**Route:** `/help`
**Meta title:** SplitRush Help Centre

The Help Centre is a short index. It links to FAQ categories and policy sections; it does not repeat the FAQ text.

#### Hero

**Headline:** How can we help?

**Supporting text:** Find answers about subscriptions, payments, wallets, withdrawals and your SplitRush account.

#### Category cards

Each card has a title, one-line description and 3–5 links to specific FAQ entries or policy sections (use anchor IDs).

| Card | Links to |
|---|---|
| **Getting started** | Create an account · Explore subscriptions · Join an offer · Become a Sharer |
| **Subscriptions** | Access instructions · Subscription expiry · Can't access a subscription · Cancelling |
| **Payments & wallet** | Funding your wallet · Funding not showing · Pending vs available earnings · Withdrawals |
| **Refunds & disputes** | Reporting a problem · Dispute window · Refund eligibility · Incomplete fulfilment |
| **Account & security** | Changing your password · Updating contact details · Staying safe (FAQ 33) |

Only include "Account closure" if a closure process exists (even if it is "contact support").

#### Footer of the page

"Still need help?" → [Contact us](/contact) · [Report a problem](/report-problem) (signed-in users).

Do not build a live chat. Do not add a chatbot.

### 17. REPORT A PROBLEM

**Route:** `/report-problem` (or reuse the existing dispute/report route)

**Rule:** If the application already has a dispute or report system, **reuse it** and link to it. Do not build a second, competing system.

#### Access

- Requires sign-in. Guests are redirected to login and then back to the form.

#### Form fields

| Field | Rules |
|---|---|
| Category | Required: Subscription access · Payment · Wallet funding · Withdrawal · Sharer fulfilment · Refund · Account security · Other |
| Related order | Optional dropdown of the user's own recent orders (preferred over free text); free-text reference as fallback |
| Subject | Required, 3–150 characters |
| Description | Required, 20–3,000 characters |
| Attachment | Optional, only if upload infrastructure exists: JPG/PNG/PDF, max 5 MB, one file, stored outside the public folder, served only to the owner and admins |

#### Requirements

- Server-side validation for all fields.
- CSRF protection and rate limiting (e.g. 10 reports per user per day).
- Report linked to the signed-in user's ID; the order dropdown only lists that user's orders.
- Users can only view their own reports.
- Do not ask for passwords, OTPs, PINs or full card numbers. Show a warning above the form.
- Validate file type by content, not only by extension.

**Success message:** "Your report has been submitted. Our team will review it and update you by email."

---

## PART 6 — BUSINESS RULES TO VERIFY

All pages must match the real business model. During Stage 1–2 the agent fills in the "Found in code" column and reports every mismatch.

| Area | Intended rule | Found in code | Match? |
|---|---|---|---|
| Platform | Subscription-sharing marketplace | | |
| Roles | Joiner and Sharer (one account can be both) | | |
| Currency | NGN | | |
| Wallets | Separate Joiner and Sharer wallets | | |
| Wallet funding | Paystack Dedicated Virtual Account, credited on verified `charge.success` | | |
| DVA consent | Consent requested and recorded before account creation | | |
| Join checkout | Joiner wallet and Flutterwave dynamic bank-transfer flow | | |
| Sharer earnings | Pending before release | | |
| Earnings release | After 30-day subscription period, no open dispute or hold | | |
| Joiner cancellation | No automatic refund for voluntary cancellation during active period | | |
| Unspent Joiner balance | Per D3 | | |
| Sharer failure | Refund/adjustment for the unfulfilled part, reviewed | | |
| Dispute window | Per D4; 48 hours after recorded expiry | | |
| Refund destination | Per D5 | | |
| Payouts | Available earnings only, to a verified bank account, via Paystack Transfers | | |
| Pricing cap | Sharer price limited relative to original price (record the actual limit) | | |
| Platform fee | Per D10 | | |

If a rule differs in code, **report it and wait** for the owner to confirm which is correct. Do not silently change either the content or the code.

---

## PART 7 — LEGAL AND COMPLIANCE CHECKLIST

### 17.1 Before publishing legal pages

- [ ] Terms of Service reviewed by a qualified Nigerian lawyer.
- [ ] Privacy Policy reviewed against the Nigeria Data Protection Act 2023 and NDPC guidance.
- [ ] Liability, governing-law and dispute-resolution clauses drafted by the lawyer.
- [ ] Legal entity name (D1) confirmed and consistent across Terms, footer, Paystack and Flutterwave business names.

### 17.2 Money held on the platform

- [ ] Legal/compliance advice on holding Joiner wallet balances and pending Sharer earnings, and whether this requires a licence or a specific arrangement with the payment providers.
- [ ] Confirm the wording "wallet balances are not bank deposits" is accurate.
- [ ] Confirm how pending funds are actually held (Paystack balance vs bank account) and that the description matches.

### 17.3 Payment providers

- [ ] Confirm Paystack DVA terms (including express customer consent) are met and consent is recorded.
- [ ] Confirm each provider's responsibilities and the user-facing wording about them.
- [ ] Confirm refund mechanisms supported by each provider.

### 17.4 Subscription-provider terms

- [ ] Review the terms of every service that may be listed. Many streaming services limit sharing to one household; listing those seats may breach their terms and expose users and SplitRush to account bans or legal risk.
- [ ] Owner confirms the allowed-services list (D12) after review.

### 17.5 Do not publish

- An AML/KYC policy page unless a real, implemented policy exists.
- Any claim that SplitRush is licensed, regulated, insured, certified or approved, unless verified in writing.
- Any claim of escrow or guaranteed buyer protection.

---

## PART 8 — PRESENTATION AND TECHNICAL REQUIREMENTS

### 18. Content presentation

All informational pages share one layout partial (e.g. `views/layouts/info-page.ejs` or a partial pair) with:

- Page title (H1) and short introduction.
- Logical H2/H3 headings (no skipped levels).
- Readable paragraphs: max line length about 70 characters on desktop.
- Bulleted lists where helpful; adequate whitespace.
- Responsive typography using existing variables.
- Consistent brand styling.

**Legal page layout:**

```
Page title
Last updated: <date>
Short introduction
Table of contents (anchor links)
Numbered sections
Contact information
```

- Desktop: a small sticky table of contents is allowed if it fits `DESIGN.md`.
- Mobile: normal scrolling, table of contents at the top.
- No tabs or accordions for legal text.
- Legal pages must be printable (basic `@media print` rules: hide header/footer navigation).

### 19. Technical implementation

#### Frontend

- EJS templates and existing partials only.
- Suggested files (adapt to existing conventions):
  - `views/partials/site-footer.ejs` (full + compact variants)
  - `views/partials/info-page-header.ejs`
  - `views/pages/how-it-works.ejs`
  - `views/pages/about.ejs`
  - `views/pages/faqs.ejs`
  - `views/pages/contact.ejs`
  - `views/pages/help.ejs`
  - `views/pages/terms.ejs`
  - `views/pages/privacy.ejs`
  - `views/pages/refund-policy.ejs`
  - `views/pages/report-problem.ejs` (only if no existing report/dispute view)
- Footer CSS added to the existing stylesheet structure, not a new framework.
- Placeholders (`{{…}}`) resolved from a single config object (e.g. `config/site.js`) reading from environment variables or constants. Elements depending on an unset value are not rendered.

#### Backend

- Public pages accessible without login.
- Report a Problem and any account-specific action require authentication.
- Contact and report submissions validated server-side.
- CSRF protection on all forms.
- Rate limiting on all forms.
- Parameterised SQL only.
- Errors handled without exposing stack traces or internal details.
- Reuse existing middleware for auth, CSRF, rate limiting and validation.

#### Database (only if no existing structure fits)

```sql
-- Only create if no existing support/contact storage exists.
CREATE TABLE contact_messages (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  full_name     VARCHAR(100)  NOT NULL,
  email         VARCHAR(255)  NOT NULL,
  category      VARCHAR(40)   NOT NULL,
  subject       VARCHAR(150)  NOT NULL,
  message       TEXT          NOT NULL,
  reference     VARCHAR(60)   NULL,
  ip_address    INET          NULL,
  status        VARCHAR(20)   NOT NULL DEFAULT 'new',
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
```

Adapt column types and the `users` reference to the actual schema. Propose any table in Stage 3 and wait for approval before creating a migration.

#### SEO

Where the project supports it:
- Unique `<title>` and meta description per page (provided above).
- Canonical URLs.
- Consistent "SplitRush" naming.
- Legal and help pages indexable; Report a Problem `noindex`.

No new SEO dependency.

---

## PART 9 — TESTING

### Footer
- [ ] Correct layout on desktop, tablet and mobile (no horizontal scroll at 320px).
- [ ] Every link returns HTTP 200; no dead or duplicate links.
- [ ] Anchor links scroll to the right sections.
- [ ] Guest vs signed-in states behave as specified.
- [ ] Compact variant appears on dashboard pages.
- [ ] Keyboard navigation and visible focus states work.
- [ ] Copyright year is dynamic.
- [ ] No placeholder text or unconfirmed info rendered.

### Informational and legal pages
- [ ] All pages load signed in and signed out.
- [ ] Internal links and table-of-contents anchors work.
- [ ] Content matches the business rules table (Part 6).
- [ ] No `{{…}}` placeholders visible.
- [ ] Mobile layout readable.

### Contact form
- [ ] Valid submission stored/sent and success message shown.
- [ ] Each invalid field rejected with a clear message.
- [ ] CSRF failure rejected.
- [ ] Rate limit triggers.
- [ ] Honeypot submissions silently dropped.
- [ ] HTML/script in inputs is escaped everywhere it is displayed.

### Report a Problem
- [ ] Guests redirected to login.
- [ ] Report linked to the correct user.
- [ ] Order dropdown lists only the user's own orders.
- [ ] Users cannot view other users' reports (test by changing IDs in URLs).
- [ ] Attachment type and size limits enforced.

### Regression
Confirm nothing changed in:
- [ ] Landing page
- [ ] Login, registration, Google sign-in
- [ ] Dashboard
- [ ] Explore subscriptions, My Subs
- [ ] Joiner wallet and Sharer wallet
- [ ] Paystack DVA funding
- [ ] Flutterwave join checkout
- [ ] Subscription purchases and Sharer listings
- [ ] Withdrawals

---

## PART 10 — IMPLEMENTATION STAGES

### Stage 1 — Inspection (no code changes)
Inspect everything in §2. Record existing footer, pages, routes, components, support functionality, business rules and legal content.

### Stage 2 — Content and rules review (no code changes)
- Fill in the "Found in code" column of Part 6.
- List features that exist vs do not exist.
- List every unresolved Part 0 decision.
- List content requiring legal review.
- List any conflicts between this document and the code.

> ### ⛔ STOP — wait for owner approval
> Present the Stage 1–2 report. Do not continue until the owner answers the open decisions and confirms the business rules.

### Stage 3 — Implementation plan (no code changes)
Present: files to create, files to modify, routes to add, components to reuse, database changes (with migration), dependencies (ideally none).

> ### ⛔ STOP — wait for owner approval
> Do not write code until the owner approves the plan.

### Stage 4 — Footer
Build the shared footer partial (full + compact) and the link config. Add it to public and dashboard layouts.

### Stage 5 — Informational pages
How It Works, About, FAQs, Contact (static parts) and Help Centre, using the content in Part 3 and Part 5.

### Stage 6 — Legal pages
Terms, Privacy and Refund & Cancellation Policy using Part 4. Leave clearly marked gaps for unconfirmed items; render nothing for unresolved placeholders.

### Stage 7 — Forms
Connect the contact form and Report a Problem (or link the existing dispute system). Validation, CSRF, rate limiting, storage/email.

### Stage 8 — Testing
Run every check in Part 9.

### Stage 9 — Final report
Provide:
1. Summary of what was built.
2. Files created.
3. Files modified.
4. Routes added.
5. Components reused.
6. Database changes (if any).
7. Tests performed and results.
8. Broken, incomplete or hidden features (and why).
9. Legal content still requiring review.
10. Business information still needed before publication (remaining Part 0 items).

---

## Final instructions

The goal is a lean, credible, professional footer and a small set of accurate pages that make SplitRush easier to understand and safer to use.

Prioritise accurate information, working links, clear policies, consistent design, mobile responsiveness, security and maintainability.

Do not invent content to fill space. Do not build features without backend support. Do not modify payment, wallet, subscription, earnings or dispute logic.

---

## Appendix — Changes from v1

| # | Change | Reason |
|---|---|---|
| 1 | Added Part 0 decision table and placeholder convention | Stops the agent inventing business details; makes gaps visible |
| 2 | Added unspent Joiner wallet balance rule (D3) | Most common user question; missing from v1 |
| 3 | Added DVA consent to FAQs, Terms, Privacy and rules table | Paystack requires express customer consent before creating a dedicated virtual account |
| 4 | Added payout data sharing and account-name confirmation to Privacy/Terms | Withdrawals send bank details to the payment provider |
| 5 | Clarified dispute timing (D4) | v1 was ambiguous about problems during the active period |
| 6 | Added legal entity (D1) and operator line | Terms must name the contracting business; must match payment-provider business name |
| 7 | Named the Nigeria Data Protection Act 2023 and NDPC; added legal-basis table | v1 referred only to "applicable requirements" |
| 8 | Removed duplicate Contact link; For Joiners/Sharers made anchor links | v1 had two links to `/contact` and contradicted its own "no separate pages" rule |
| 9 | Added STOP gates after Stage 2 and Stage 3 | v1 had no explicit approval point before coding |
| 10 | Dynamic copyright year | v1 hardcoded 2026 |
| 11 | Added fees (D10), minimum age (D11), allowed services (D12) | Required for honest Terms and provider-terms compliance |
| 12 | Added compact dashboard footer, accessibility rules, contact table schema, print styles, security tests | Implementation detail missing from v1 |
| 13 | Added "never ask for password/OTP" FAQ and warnings on forms | Reduces social-engineering risk |

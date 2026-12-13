# DESIGN.md — Reosplit

The design system for the Reosplit web app (Express + EJS). It describes the approved landing page and the rules for extending it to every other view.

**Source of truth:** `style.css` from the approved design. If this file and `style.css` ever disagree, `style.css` wins.

**Default theme:** Blue (Meta-style) on a white page. A magenta alternative is in §2.3: swapping five tokens is the only change needed.

---

## 1. Principles

1. **Clear before clever.** People are paying a stranger for a seat on a subscription. Every screen should answer: what is it, what does it cost, how many seats are left, is it safe.
2. **One action colour.** The brand colour is only for actions and "you are here" states: buttons, the selected category, links-as-buttons, the seat bar. Everything else is black, white and grey.
3. **Orange means a deal.** The orange accent is reserved for "% off" and "Filling fast / Last seat". Never use it for anything else.
4. **Heavy headlines, quiet body.** Large, tight, near-black headlines. Body text is calm and readable.
5. **White page, white cards, thin borders.** Use light grey bands (`#F6F6F6`) only to separate a section. No gradients and no heavy shadows.
6. **Real data only.** Never hard-code plans, prices, names or numbers into a view.

---

## 2. Colour

### 2.1 Tokens (default — blue)

| Token | Hex | Use |
|---|---|---|
| `--brand-500` | `#0040DC` | Logo, seat bar fill, icons |
| `--brand-600` | `#0040DC` | Buttons, selected category, focus border, slider |
| `--brand-700` | `#0034B3` | Button hover, brand text on tints (badges, step numbers) |
| `--brand-200` | `#B3C6F5` | Focus ring |
| `--brand-100` | `#F6F6F6` | Badge / step-number background |
| `--deal-500` | `#FF6B00` | Deal icons only (tag, flame) — never text |
| `--deal-700` | `#A84300` | Deal text ("% off", "Filling fast") |
| `--deal-100` | `#FFF1E6` | "% off" pill background |
| `--black` | `#111112` | Headlines |
| `--ink-800` | `#1C1E21` | Chip text |
| `--ink-900` | `#111112` | Selected switch option, taken seats, footer background |
| `--gray-900` | `#1C1E21` | Body text, nav links |
| `--gray-500` | `#606770` | Muted text (5.8:1 on white) |
| `--gray-300` | `#CBD2D9` | Input / select / arrow borders |
| `--gray-100` | `#1111121F` | Hairline borders (cards, chips, dividers) |
| `--gray-50` | `#F6F6F6` | Soft fills, grey section bands, search field |
| `--rule` | `#1111121F` | Dividers |
| `--hover-border` | `#11111273` | Card border on hover |
| `--link` | `#385898` | Inline text links |
| `--white` / `--page` | `#FFFFFF` | Page and card background |
| `--text-dark` | `#DADDE1` | Text on the dark footer |
| `--line-dark` | `#FFFFFF1A` | Borders on the dark footer |
| (literal) | `#E4E6EA` | Seat bar track |

### 2.2 Rules
- **White on brand:** `#0040DC` gives 7.6:1, so it's safe at any size.
- **Brand text on tints:** use `--brand-700` for small text.
- **Deal colours:** orange text is always `--deal-700`. `--deal-500` is for icons only (2.9:1 on white).
- **Grey text:** never put grey text on a grey band. Muted text belongs on white.
- **Avoid these pairings:** brand blue on grey, and light grey text on white.

### 2.3 Magenta alternative
Replace only these tokens:

```css
--brand-500: #F01DD8;   /* logo, seat bar, icons — never text */
--brand-600: #D10FBB;   /* buttons, selected states (white text 4.7:1) */
--brand-700: #B00A9C;   /* hover, magenta text on tints */
--brand-200: #F7C2EF;   /* focus ring */
--brand-100: #FDE9FB;   /* badge / step-number background */
--link:      #B00A9C;
```
White text is **not** readable on `#F01DD8`, so text, borders behind text and buttons always use `--brand-600` or darker.

---

## 3. Typography

**Font:** Figtree (Google Fonts), weights 400, 500, 600 and 700. **Semibold (600) is the heaviest weight, except H1 and H2 (700).** **Money on subscription and wallet cards uses Inter** (`--font-money`): Inter 700 for the big amounts, Inter 400 for the light ones (period, crossed-out price, pending line); owner decision 2026-12-13.

```html
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600&display=swap" rel="stylesheet">
```
`--font: "Figtree", "Segoe UI", Helvetica, Arial, sans-serif;`

Mobile sizes apply below 768px (`@media (max-width: 768px)`).

| Token | Use | Size / line-height (desktop) | Mobile size | Weight | Tracking | Colour |
|---|---|---|---|---|---|---|
| `display` | Hero headline (H1) | 64px / 1.1 | 56px | 600 (bold) | -0.01em | `--black` |
| `h2-lg` | Large section headline | 48px / 1.1 | 42px | 600 (bold) | -0.01em | `--black` |
| `h2` | Standard section heading | 32px / 1.25 | 28px | 600 (bold) | -0.01em | `--black` |
| `h4` | Promo / card heading | 24px / 1.33 | 21px | 600 | 0 | `--black` |
| `h3` | Step / feature title | 21px / 1.4 | 18px | 500 | 0 | `--black` |
| `lead` | Hero subtitle, intro text | 18px / 1.4 | 16px | 400 | 0 | `--gray-500` (muted) |
| `body` | Default paragraph text | 16px / 1.5 | 16px | 400 | 0 | `--gray-900` |
| `small` | Nav, breadcrumbs, captions | 14px / 22px | 14px | 400 (nav links 500) | 0 | `--gray-500` (captions), `--gray-900` (nav links) |
| `button` | Buttons and labels | 14px / 22px | 14px | 600 | 0 | Set by the button (e.g. `--white` on `--brand-600`) |

**Text colours** (existing tokens from §2.1; no new colours):

| Role | Token |
|---|---|
| Primary text | `--black` for headings, `--gray-900` for body text and nav links |
| Muted text | `--gray-500`: lead paragraphs and secondary copy |
| Subtle text | `--gray-500` for fine print on white; `--text-dark` for footer text (on the dark footer) |
| Link | `--link` |

**Principles:**
1. **H1 and H2 are bold** (700; owner decision 2026-12-13), with a tight line height (1.1 for `display` and `h2-lg`) and slight negative tracking (-0.01em).
2. **Titles** (`h3`) use 500. **Buttons, labels and card headings** (`h4`) use 600 for emphasis.
3. **Body text** uses a line height of 1.4–1.5 for readability.
4. **Muted colour** (`--gray-500`) for lead paragraphs and secondary copy; **subtle colour** for fine print and footer text (`--gray-500` on white, `--text-dark` on the dark footer).

**Rules:**
- **Headlines:** use `text-wrap: balance`. Keep them to one colour, never a coloured word inside a headline.
- **Prices and counts:** use `font-variant-numeric: tabular-nums`.
- **Letter case:** only buttons and LOG IN are uppercase. Everything else is sentence case.

**CSS** (ready to use; colours are the existing tokens from §2.1):

```css
:root {
  --font: "Figtree", "Segoe UI", Helvetica, Arial, sans-serif;
}

body { font-family: var(--font); }

.type-display { font-size: 64px; line-height: 1.1;  font-weight: 600; letter-spacing: -0.01em; color: var(--black); }
.type-h2-lg   { font-size: 48px; line-height: 1.1;  font-weight: 600; letter-spacing: -0.01em; color: var(--black); }
.type-h2      { font-size: 32px; line-height: 1.25; font-weight: 600; letter-spacing: -0.01em; color: var(--black); }
.type-h4      { font-size: 24px; line-height: 1.33; font-weight: 600; letter-spacing: 0;       color: var(--black); }
.type-h3      { font-size: 21px; line-height: 1.4;  font-weight: 500; letter-spacing: 0;       color: var(--black); }
.type-lead    { font-size: 18px; line-height: 1.4;  font-weight: 400; letter-spacing: 0;       color: var(--gray-500); }
.type-body    { font-size: 16px; line-height: 1.5;  font-weight: 400; letter-spacing: 0;       color: var(--gray-900); }
.type-small   { font-size: 14px; line-height: 22px; font-weight: 400; letter-spacing: 0;       color: var(--gray-500); }
.type-small--nav { font-weight: 500; color: var(--gray-900); }   /* nav links */
.type-button  { font-size: 14px; line-height: 22px; font-weight: 600; letter-spacing: 0; }   /* colour comes from the button */

.type-display, .type-h2-lg, .type-h2 { text-wrap: balance; }

@media (max-width: 768px) {
  .type-display { font-size: 56px; }
  .type-h2-lg   { font-size: 42px; }
  .type-h2      { font-size: 28px; }
  .type-h4      { font-size: 21px; }
  .type-h3      { font-size: 18px; }
  .type-lead    { font-size: 16px; }
}
```

---

## 4. Layout, shape, spacing

| Token | Value |
|---|---|
| `--container` | 1360px max; side gutters `max(5vw, 20px)` |
| `--section-y` | `clamp(72px, 9vw, 120px)` top/bottom padding per section |
| `--r-btn` | 999px (pill buttons, sort select) |
| `--r-pill` | 999px (chips, badges, switch) |
| `--r-card` | 16px (cards, panels) |
| `--r-input` | 12px (text inputs) |

- **Spacing scale:** 4 · 8 · 12 · 16 · 20 · 24 · 32 · 40 · 48 · 56 · 72.
- **Plan grid:** 3 columns with a 32px gap, 2 columns ≤ 1100px, 1 column ≤ 760px.
- **Section heads:** centred, max 900px, with a lead line of max 640px. Leave a 56px gap before the content.
- **Elevation:** flat. The only shadows are on the nav once scrolled (`0 4px 16px rgba(17,17,18,.06)`) and on the category arrow buttons.

**Breakpoints:**

| Width | Change |
|---|---|
| ≤ 1100px | 2-column grid; hosts panel stacks |
| ≤ 960px | Nav links hidden |
| ≤ 760px | Phone layout: 60px nav, LOG IN hidden, 1-column grid, buttons full width |
| ≤ 360px | Smallest phones: toolbar text shrinks |
| Card width ≤ 380px / ≤ 300px | Price row steps down (container queries) |

---

## 5. Components

### 5.1 Nav (partial: `partials/nav.ejs`)
- **Bar:** white, sticky, 76px tall (60px on phones). No bottom border; a soft shadow appears once the page is scrolled.
- **Order:** logo → links (Marketplace, About us, Support) → *(push right)* → search icon → LOG IN → SIGN UP.
- **Links:** 16px/500, padding 10×14, pill hover with a `--gray-50` background and brand-coloured text.
- **Search icon:** 48px round button with no border, hover `--gray-50`. Clicking it opens a search panel under the bar, max 720px wide, and the icon turns into a brand-coloured ✕. Escape closes it, and closing clears the query. `/` opens it.
- **LOG IN:** text styled like a button label (15px/700, uppercase, +0.04em). **SIGN UP:** primary pill button, 52px (44px on phones).

### 5.2 Buttons
| Variant | Fill | Text | Border |
|---|---|---|---|
| Primary | `--brand-600` → hover `--brand-700` | white | 2px same |
| Outline | white → hover `--brand-100` | `--brand-600` | 2px `--brand-600` |

- **Size:** 56px tall, 0 40px padding, pill radius. The nav button is 52px with 0 20px padding.
- **Pairs:** primary first, 12px gap. Full width on phones.
- **Arrow:** a trailing `→` only on outline buttons that go somewhere ("Share your plan →", "How hosting works →"). JOIN NOW has no arrow.

### 5.3 Hero
- **Order:** centred H1 → lead → button pair.
- **H1:** "Share the price of" with a rotating service name on its own line (Netflix, Spotify, ChatGPT, Canva, YouTube, every 2.6s). It doesn't rotate when the visitor's device asks for reduced motion.
- **No artwork:** no illustrations, mock-ups or patterns.

### 5.4 Category pills (`.chips--cats`)
- **Row:** one line that never wraps. It's centred when the pills fit and scrolls sideways when they don't (touch, trackpad, mouse drag, arrow keys).
- **Arrows:** 44px round ‹ › buttons appear only when there's more to scroll that way.
- **Pill:** 52px tall (46px on phones), padding 0 20px, 1.5px `--gray-100` border, label 16–20px/700 in `--ink-800`, then a 22px line icon.
- **Selected:** white fill, `--brand-600` border, text and icon. No solid fill.
- **Tapping a pill:** scrolls it to the centre.
- **Categories:** All plans · Streaming · Music · AI tools · Productivity · Learning · Security.

### 5.5 Toolbar
- **Row:** a 1px `--rule` line on top, then "**12 plans** · 28 open seats" on the left (16px, `--gray-500`, number bold black) and a sort `<select>` on the right.
- **Sort options:** Filling fast · Lowest price · Biggest saving. The select is a white pill with a `--gray-300` border.

### 5.6 Plan card (the core component)

```
┌──────────────────────────────────────┐
│ [N]  Netflix              ✓ Verified │  tile · name/plan · host badge
│      Premium 4K                 host │
│──────────────────────────────────────│
│ ₦2,200 /mo  ₦8,500        🏷 74% off │  price row
│ 2 of 4 seats left       🔥 Filling fast│
│ ████████████░░░░░░░░░░░░░░░░░░░░░░░░ │  seat bar
│ [            JOIN NOW              ] │
└──────────────────────────────────────┘
```

- **Card:** white, 1px `--gray-100` border, 16px radius, 28px padding (22px on phones), 20px gap between rows. Hover: border becomes `--hover-border`. `container-type: inline-size`.
- **Tile:** 52px square, 14px radius, filled with the service's brand colour, white initial (22px/800).
- **Name:** 20px/700. **Plan:** 14px `--gray-500`, a single line ending in an ellipsis if too long. **Do not show internal IDs** (e.g. #0031).
- **Host badge:** pill in the top-right corner, `--brand-100` background, `--brand-700` text, ✓ icon. Text is "Verified host" or "Reosplit managed".
- **Price row:** a divider on top. `[₦price][/mo][₦original crossed out]` all share one baseline. The "% off" pill sits on the right, vertically centred against the price. It always stays on one line: narrow cards shrink it through container queries, and the tag icon is dropped below 300px.
  - "% off" pill: `--deal-100` background, `--deal-700` text 13px/700, with a tag icon in `--deal-500`.
- **Seats:** "x of y seats left" (15px/600) on the left. On the right, a flame icon plus "Filling fast" when 2 are left, or "Last seat" when 1 is left (13px/700 `--deal-700`, flame `--deal-500`, gentle flicker).
- **Seat bar:** 6px tall, `#E4E6EA` track with no border, `--brand-500` fill. Width = `seats_taken / seats_total`. `role="img"` with `aria-label="2 of 4 seats taken"`.
- **Button:** primary JOIN NOW, full width, linking to the join route for that offer.

**Markup (EJS):**
```ejs
<article class="card">
  <div class="card__top">
    <span class="tile" style="--tile: <%= offer.brandColor %>" aria-hidden="true"><%= offer.serviceName.charAt(0) %></span>
    <div class="card__name">
      <h3><%= offer.serviceName %></h3>
      <p class="card__plan"><%= offer.planName %></p>
    </div>
    <span class="badge"><!-- check icon --><%= offer.hostType === 'managed' ? 'Reosplit managed' : 'Verified host' %></span>
  </div>

  <div class="price">
    <span class="price__main">
      <strong><%= naira(offer.priceKobo) %></strong><span class="price__per">/mo</span>
      <s><%= naira(offer.originalPriceKobo) %></s>
    </span>
    <em class="price__off"><!-- tag icon --><%= discountPct %>% off</em>
  </div>

  <div class="seats">
    <div class="seats__row">
      <span class="seats__left"><%= left %> of <%= offer.seatsTotal %> seats left</span>
      <% if (left === 1) { %><span class="hot"><!-- flame -->Last seat</span>
      <% } else if (left === 2) { %><span class="hot"><!-- flame -->Filling fast</span><% } %>
    </div>
    <span class="seats__line" role="img" aria-label="<%= offer.seatsTaken %> of <%= offer.seatsTotal %> seats taken">
      <span class="seats__fill" style="width: <%= filledPct %>%"></span>
    </span>
  </div>

  <a href="/offers/<%= offer.id %>/join" class="btn btn--primary btn--block">Join now</a>
</article>
```
Field names are examples. Map them to whatever your controllers actually pass.

**Calculations (do these server-side or in one helper):**
- `left = seatsTotal - seatsTaken`. Hide cards with `left <= 0`.
- `discountPct = Math.round((1 - price / originalPrice) * 100)`.
- `filledPct = Math.round(seatsTaken / seatsTotal * 100)`.

### 5.7 Empty state
A dashed `--gray-300` box with a 16px radius and 72px padding, centred: "**No plans match that yet.** Try another category, or list your own plan." (the last part is a link).

### 5.8 Switch (How it works)
- **Container:** white pill with a 1px `--gray-100` border and 5px padding.
- **Options:** 48px pills, 17px/600, `--gray-500`. The selected one is filled `--ink-900` with white text.
- **Behaviour:** toggles between two sets of steps (joining / hosting).

### 5.9 Step card
- **Card:** white, 1px `--gray-100` border, 16px radius, padding 36/34/40.
- **Number:** 44px circle, `--brand-100` background, `--brand-700` digit.
- **Text:** H3 at 24px, body in `--gray-500`. Three per row (stacked on phones).
- **Section:** sits on a full-width `--gray-50` band.

### 5.10 Feature
- **Rule:** a 1px black line on top with 28px padding below it.
- **Content:** 32px black line icon, H3, then body text (max 380px).
- **Grid:** 3 columns (1 on phones).

### 5.11 Hosts panel + calculator
- **Panel:** `--gray-50`, 16px radius, two columns: copy on the left, calculator on the right (stacked ≤ 1100px). The "For hosts" badge is white.
- **Calculator:**
  - Card: white with a 1px border.
  - Price input: 12px radius.
  - Range slider: brand-coloured thumb.
  - Seat dots: 22px; the host's seat is filled `--ink-900`, open seats are `--brand-500` rings.
  - Results: two big numbers, with "You get back" in the brand colour.
  - Formula: `each = price / (seats + 1)`, `earn = each * seats * 0.9` (10% fee).

### 5.12 FAQ
- **Item:** a `<details name="faq">` accordion, one open at a time, with `--rule` dividers.
- **Question:** 22px/700 (18px on phones). A +/− icon on the right; the question turns brand-coloured on hover.

### 5.13 Footer (partial: `partials/footer.ejs`)
- **Colours:** `--ink-900` background, `--text-dark` text, white headings and logo text.
- **Columns:** brand blurb, then Explore / Hosts / Company. Collapses to 2 columns on phones.
- **Bottom row:** `--line-dark` top border, "© year Reosplit" and "Not affiliated with the services listed. Trademarks belong to their owners."

### 5.14 Icons
- **Style:** line icons, 24 viewBox, 2px stroke, round caps and joins, `currentColor`.
- **Filled exceptions:** only the flame (deal) and the tag dot.
- **No emoji in the UI.**

---

## 6. Data and money

- **Storage:** money is stored in **kobo**.
- **Display:** convert for display only, in one helper, with no decimals:
  ```js
  const naira = (kobo) => "₦" + Math.round(kobo / 100).toLocaleString("en-NG");
  ```
- **Escaping:** always escape database/user text in EJS (`<%= %>`). Never use `<%- %>` for it.
- **Service tile colour:** store it per service (e.g. `services.brand_color`), with a fallback of `--black`.
- **Missing data:** if `originalPrice` is missing or ≤ price, hide the crossed-out price and the "% off" pill. Don't show "0% off".

---

## 7. Behaviour (vanilla JS, `public/js/main.js`)

| Feature | Behaviour |
|---|---|
| Category pills | Filter by category (prefer a `?category=` query string if the backend supports it). Selected pill scrolls into view. |
| Search | Nav icon opens the panel; typing filters by service, plan or category (debounced 150ms); Enter scrolls to results; Escape/✕ closes and clears. |
| Sort | Filling fast (fewest seats left first, then price), Lowest price, Biggest saving. |
| Show more | Shows 9 plans at a time. |
| How it works switch | Toggles the joining / hosting step lists. |
| Calculator | Updates live on input. |
| Nav | Adds `.is-scrolled` after 8px of scroll. |

All motion is short (150–450ms) and turns off under `prefers-reduced-motion`.

---

## 8. Accessibility checklist
- **Focus:** a visible focus ring everywhere (`3px solid --brand-200`, 2px offset).
- **Targets:** tap targets are at least 44px.
- **Icon buttons:** they have `aria-label`s, and the search toggle uses `aria-expanded`.
- **Pills and switch:** they use `role="tablist"` / `role="tab"` / `aria-selected`.
- **Seat bar:** has an `aria-label` describing seats taken.
- **Contrast:** all text meets WCAG AA, including the colour rules in §2.2.
- **Width:** the page never scrolls sideways, down to 320px wide.

---

## 9. Do / Don't

| Do | Don't |
|---|---|
| Use the brand colour only for actions and selected states | Use brand colour for headings or decoration |
| Keep orange for "% off" and "Filling fast" only | Use orange for warnings, errors or other labels |
| Show "x of y seats left" plus the seat bar | Show raw IDs like #0031 on cards |
| Keep price, /mo, old price and % off on one line | Let the price row wrap or overlap |
| Uppercase only buttons and LOG IN | Uppercase headings, badges or nav links |
| White page, white cards, grey bands to separate sections | Gradients, heavy shadows, patterned backgrounds |
| Pull every value from the database | Hard-code sample plans or prices in views |

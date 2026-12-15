// Public information and legal pages (design/FOOTER.md Parts 3–5). Every number the pages quote
// (fees, limits, time windows) comes from the same constants/settings the money code uses, so the
// text can't drift from the rules. Business facts come from src/config/site.js (res.locals.site).
const { asyncHandler } = require('../utils/errors');
const C = require('../config/constants');
const { SITE } = require('../config/site');
const { getSetting } = require('../config/settings');
const pricing = require('../services/pricingService');
const wallet = require('../services/walletService');
const contact = require('../services/contactService');
const helpFaqs = require('../content/helpFaqs');
const passwordPolicy = require('../utils/passwordPolicy');

const PAGES = {
  'how-it-works': {
    title: 'How SplitRush Works — Share Subscriptions, Split the Cost',
    description: 'Learn how to join shared subscriptions as a Joiner or share your available seats as a Sharer on SplitRush.',
  },
  about: {
    title: 'About SplitRush',
    description: 'SplitRush is a subscription-sharing marketplace that helps people in Nigeria share the cost of eligible subscriptions.',
  },
  faqs: {
    title: 'SplitRush FAQs',
    description: 'Answers to common questions about joining and sharing subscriptions, wallets, earnings, withdrawals, refunds and disputes on SplitRush.',
    pageJs: ['info'],
  },
  contact: {
    title: 'Contact SplitRush',
    description: 'Get help with subscriptions, payments, wallets, withdrawals or your SplitRush account.',
    pageJs: ['contact'],
  },
  help: {
    title: 'SplitRush Help Centre',
    description: 'Find answers about subscriptions, payments, wallets, withdrawals and your SplitRush account.',
  },
  terms: {
    title: 'Terms of Service | SplitRush',
    description: 'The terms that govern your use of the SplitRush subscription-sharing marketplace.',
    pageJs: ['info'],
  },
  privacy: {
    title: 'Privacy Policy | SplitRush',
    description: 'What personal information SplitRush collects, why, who it is shared with and your rights.',
    pageJs: ['info'],
  },
  'refund-policy': {
    title: 'Refund & Cancellation Policy | SplitRush',
    description: 'How SplitRush handles cancellations, access problems, wallet balances and refunds.',
    pageJs: ['info'],
  },
};

const HOURS = (ms) => Math.round(ms / C.HOUR);
const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`;
const pct = (bps) => `${Number(bps) / 100}%`;

// Live rules quoted by the pages.
async function facts() {
  const [minPayout, holdbackDays, listingCap, profit, maxWithdrawal, dailyWithdrawal] = await Promise.all([
    getSetting('min_payout'), getSetting('new_tier_holdback_days'), getSetting('new_tier_listing_cap'), pricing.profitLimits(),
    getSetting('max_withdrawal'), getSetting('daily_withdrawal_limit'),
  ]);
  return {
    serviceFee: pct(C.COMMISSION_BPS),                    // joiners pay this on top of the seat price
    profitFee: pct(pricing.PROFIT_FEE_BPS),               // SplitRush's share of a sharer's profit
    profitMin: pct(profit.minBps),
    profitMax: pct(profit.maxBps),
    periodDays: Math.round(C.MEMBERSHIP_MS / (24 * C.HOUR)),
    deliveryHours: HOURS(C.INVITATION_DEADLINE_MS),       // invite must be sent within this
    autoConfirmHours: HOURS(C.AUTO_CONFIRM_MS),           // silence counts as working access
    fixHours: HOURS(C.FIX_WINDOW_MS),                     // sharer's time to fix a reported problem
    refundLookbackHours: HOURS(C.REFUND_LOOKBACK_MS),      // automatic refunds count from at most this long before a report
    neverWorkedHours: HOURS(C.NEVER_WORKED_REPORT_MS),    // "never worked" counts from delivery if reported within this
    disputeAfterHours: HOURS(C.FINAL_WINDOW_MS),          // case window after the recorded end
    sharerReplyHours: HOURS(C.SHARER_RESPONSE_MS),
    appealHours: HOURS(C.APPEAL_WINDOW_MS),
    deMinimisHours: C.DE_MINIMIS_HOURS,                   // fixed interruptions up to this total aren't refunded
    groupReportThreshold: C.GROUP_REPORT_THRESHOLD,       // members reporting within the window pause a listing
    groupReportHours: HOURS(C.GROUP_REPORT_WINDOW_MS),
    releaseAfterHours: HOURS(C.FINAL_WINDOW_MS),          // earnings release: period end + this
    newSharerHoldDays: Number(holdbackDays),
    newSharerListingCap: Number(listingCap),
    newAccountWaitHours: HOURS(C.NEW_ACCOUNT_WAIT_MS),      // every new bank account is usable this long after it was added
    securityCooldownHours: HOURS(C.SECURITY_COOLDOWN_MS),   // withdrawals pause after a password, email, legal-name change or PIN reset
    minWithdrawal: naira(minPayout),
    maxWithdrawal: naira(maxWithdrawal),
    dailyWithdrawalLimit: naira(dailyWithdrawal),
    payoutTimeText: SITE.payoutTimeText,                  // M1: withdrawals are paid by hand within this
    pinLength: C.WITHDRAWAL_PIN_LENGTH,
    pinMaxAttempts: C.WITHDRAWAL_PIN_MAX_ATTEMPTS,
    walletCap: naira(wallet.MAX_WALLET_BALANCE),
    flwMinDeposit: naira(wallet.MIN_DEPOSIT),
    flwMaxDeposit: naira(wallet.MAX_DEPOSIT),
    approvalHours: HOURS(C.APPROVAL_HOLD_MS),             // sharer's time to approve a join request
    payAfterApprovalMinutes: Math.round(C.PAYMENT_HOLD_MS / (60 * 1000)),
    passwordMin: passwordPolicy.MIN,
    passwordMax: passwordPolicy.MAX,
    emailChangeHours: require('../services/settingsService').EMAIL_CHANGE_TTL_HOURS,
  };
}

function page(route) {
  const meta = PAGES[route];
  return asyncHandler(async (req, res) => {
    const extra = route === 'contact' ? await contact.formLocals(req) : {};
    const pageFacts = await facts();
    // Help Centre and FAQs read the one content file (src/content/helpFaqs.js).
    if (route === 'help' || route === 'faqs') extra.helpCategories = helpFaqs.categories(pageFacts, res.locals.site || {});
    res.render(`pages/${route}`, {
      title: meta.title,
      metaDescription: meta.description,
      canonicalPath: `/${route}`,
      user: req.user || null,
      bodyClass: 'page-home page-info',
      pageCss: ['home', 'info'],
      pageJs: meta.pageJs || [],
      facts: pageFacts,
      ...extra,
    });
  });
}

// /help/<category>: one Help Centre category with its questions. Unknown categories fall through to 404.
const helpCategory = asyncHandler(async (req, res, next) => {
  if (!helpFaqs.bySlug(req.params.category)) return next();
  const pageFacts = await facts();
  const all = helpFaqs.categories(pageFacts, res.locals.site || {});
  const category = all.find((c) => c.slug === req.params.category);
  res.render('pages/help-category', {
    title: `${category.title} | SplitRush Help Centre`,
    metaDescription: category.description,
    canonicalPath: `/help/${category.slug}`,
    user: req.user || null,
    bodyClass: 'page-home page-info',
    pageCss: ['home', 'info'],
    pageJs: ['info'],
    facts: pageFacts,
    category,
    otherCategories: all.filter((c) => c.slug !== category.slug),
  });
});

module.exports = { page, facts, PAGES, helpCategory };

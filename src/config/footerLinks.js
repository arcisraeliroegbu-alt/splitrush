// Footer links (design/FOOTER.md §4). Set `enabled: false` to hide a link while its page isn't live;
// only links to working routes may be enabled (test/info-pages.test.js checks every one returns 200).
// Account links depend on who is looking: guests see Sign in / Create account, members see their own.

const GROUPS = [
  {
    id: 'explore',
    heading: 'Explore',
    links: [
      { label: 'How It Works', href: '/how-it-works', enabled: true },
      { label: 'For Joiners', href: '/how-it-works#joiners', enabled: true },
      { label: 'For Sharers', href: '/how-it-works#sharers', enabled: true },
      { label: 'FAQs', href: '/faqs', enabled: true },
    ],
  },
  {
    id: 'company',
    heading: 'Company',
    links: [
      { label: 'About SplitRush', href: '/about', enabled: true },
      { label: 'Contact', href: '/contact', enabled: true },
    ],
  },
  {
    id: 'legal',
    heading: 'Legal',
    links: [
      { label: 'Terms of Service', href: '/terms', enabled: true },
      { label: 'Privacy Policy', href: '/privacy', enabled: true },
      { label: 'Refund & Cancellation Policy', href: '/refund-policy', enabled: true },
    ],
  },
  {
    id: 'support',
    heading: 'Support',
    links: [
      { label: 'Help Centre', href: '/help', enabled: true },
      { label: 'Report a Problem', href: '/home/report-problem', enabled: true },
    ],
  },
  {
    id: 'account',
    heading: 'Account',
    guest: [
      { label: 'Sign In', href: '/?auth=login', enabled: true },
      { label: 'Create Account', href: '/?auth=signup', enabled: true },
    ],
    member: [
      { label: 'Dashboard', href: '/home', enabled: true },
      { label: 'Wallet', href: '/home/transactions', enabled: true },
    ],
  },
];

const on = (links) => links.filter((link) => link.enabled);

// The groups for a visitor (signed in or not), with disabled links and empty groups removed.
function footerGroups(signedIn) {
  return GROUPS
    .map((group) => ({
      id: group.id,
      heading: group.heading,
      links: on(group.links || (signedIn ? group.member : group.guest)),
    }))
    .filter((group) => group.links.length);
}

// Every enabled link, for tests.
function allLinks() {
  return [...new Set([
    ...GROUPS.flatMap((g) => on([...(g.links || []), ...(g.guest || []), ...(g.member || [])])),
  ].map((link) => link.href))];
}

// Settings "Privacy & support" (design/SETTINGS.md §8.2, decision S12): the same pages, in that
// order, only while their footer link is enabled.
const SETTINGS_ORDER = [
  ['/help', 'Help Centre'], ['/contact', 'Contact support'], ['/home/report-problem', 'Report a problem'],
  ['/terms', 'Terms of Service'], ['/privacy', 'Privacy Policy'], ['/refund-policy', 'Refund & Cancellation Policy'],
];
function settingsLinks() {
  const enabled = new Set(allLinks());
  return SETTINGS_ORDER.filter(([href]) => enabled.has(href)).map(([href, label]) => ({ href, label }));
}

module.exports = { footerGroups, allLinks, settingsLinks };

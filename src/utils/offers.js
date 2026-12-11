// Plan-card numbers (DESIGN.md §5.6), computed once on the server for both the landing page
// (views/partials/plan-card.ejs) and GET /api/subscriptions (public/js/dashboard-shared.js).
const PERIOD_SUFFIX = { monthly: '/mo', '30_days': '/mo', quarterly: '/3 mo', yearly: '/yr', one_time: '' };

function toOffer(listing) {
  const total = Math.max(0, Number(listing.total_seats) || 0);
  const left = Math.min(total, Math.max(0, Number(listing.available_seats) || 0));
  const taken = total - left;
  const price = Number(listing.plan_price) || 0;
  const original = Number(listing.original_price) || 0;
  const discountPct = original > price ? Math.round((1 - price / original) * 100) : 0;
  // Badge (public/images/badges): Official Store listings get a light green "SplitRush" pill with the green
  // sparkle; verified member hosts a light orange "Verified" pill with the orange mark. hostBadgeKind picks
  // the colours (.card__host-badge--official / --verified).
  let hostBadge = null;
  let hostBadgeIcon = null;
  let hostBadgeKind = null;
  if (listing.ownership_type === 'official') { hostBadge = 'SplitRush'; hostBadgeIcon = '/images/badges/splitrush.svg'; hostBadgeKind = 'official'; }
  else if (listing.verification_status === 'verified') { hostBadge = 'Verified'; hostBadgeIcon = '/images/badges/verified.svg'; hostBadgeKind = 'verified'; }
  // Card heading "<service> <plan>" and the seller line "by <username>" (Official Store: SplitRush).
  const cardTitle = [listing.service_name, listing.plan_name].filter(Boolean).join(' ') || listing.title || 'Subscription';
  const hostHandle = listing.ownership_type === 'official' ? 'SplitRush' : (listing.host_username || null);
  return {
    ...listing,
    seatsTotal: total,
    seatsLeft: left,
    seatsTaken: taken,
    filledPct: total ? Math.round((taken / total) * 100) : 0,
    discountPct,
    original: discountPct > 0 ? original : 0,
    periodSuffix: PERIOD_SUFFIX[listing.billing_period] ?? '/mo',
    hostBadge,
    hostBadgeIcon,
    hostBadgeKind,
    cardTitle,
    hostHandle,
  };
}

module.exports = { toOffer };

const db = require('../config/database');
const C = require('../config/constants');

const { toOffer } = require('../utils/offers');

exports.landing = async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim().slice(0, 100);
    const params = [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION];
    const searchClause = search
      ? `AND (lower(s.title) LIKE lower($3) OR lower(sv.name) LIKE lower($3) OR lower(cat.name) LIKE lower($3))`
      : '';
    if (search) params.push(`%${search}%`);
    const { rows: listings } = await db.query(
      `SELECT s.id,s.title,s.description,s.plan_price,s.original_price,s.currency,s.approval_mode,s.created_at,
              s.total_seats,s.ownership_type,s.sharing_method,s.is_featured,s.billing_period,
              p.name AS plan_name,sv.name AS service_name,sv.logo_path,cat.name AS category_name,
              CASE WHEN cat.status='active' THEN cat.slug END AS category_slug,
              CASE WHEN s.ownership_type='official' THEN 'SplitRush Official Store' ELSE u.full_name END AS host_name,
              u.username AS host_username,
              CASE WHEN s.ownership_type='official' THEN 'verified' ELSE op.verification_status END AS verification_status,
              GREATEST(0, s.total_seats - (
                (SELECT count(*) FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($1))
                + (SELECT count(*) FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($2))
              )) AS available_seats,
              (SELECT count(*) FROM memberships m
                WHERE m.subscription_id=s.id AND m.status='closed'
                  AND m.created_at >= now() - interval '30 days') AS completed_joins_30d
         FROM subscriptions s
         JOIN services sv ON sv.id=s.service_id
         LEFT JOIN categories cat ON cat.id=sv.category_id
         LEFT JOIN subscription_plans p ON p.id=s.plan_id
         LEFT JOIN users u ON u.id=s.owner_id
         LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
        WHERE s.status='active' AND s.approval_status='approved'
          AND sv.status='active' AND sv.eligibility_status='approved'
          AND (p.id IS NULL OR p.status='active')
        AND (s.sharing_method NOT IN ('credentials','invite_link') OR EXISTS (SELECT 1 FROM subscription_credentials sc WHERE sc.subscription_id = s.id))
          ${searchClause}
        ORDER BY (SELECT count(*) FROM memberships m
                    WHERE m.subscription_id=s.id AND m.status='closed'
                      AND m.created_at >= now() - interval '30 days') DESC,
                 s.created_at DESC LIMIT 120`,
      params);
    const { rows: categories } = await db.query(
      `SELECT id,name,slug,icon_path FROM categories WHERE status='active' ORDER BY name`);
    // Full listings are hidden (DESIGN.md §5.6); the order above is the "popular" default.
    const offers = listings.map(toOffer).filter((offer) => offer.seatsLeft > 0);
    const requestedCategory = String(req.query.category || '');
    const category = categories.some((c) => c.slug === requestedCategory) ? requestedCategory : 'all';
    // The "save up to" figure in the hero comes from live listings.
    const maxDiscount = offers.reduce((max, o) => Math.max(max, o.discountPct), 0);
    res.set('Cache-Control', 'private, no-store');
    res.render('pages/landing', {
      title: 'SplitRush | Share the price of premium subscriptions',
      offers,
      categories,
      category,
      search,
      maxDiscount,
      user: req.user || null,
      // Rule numbers quoted in the landing copy, from the same constants the code enforces.
      rules: { fixHours: Math.round(C.FIX_WINDOW_MS / C.HOUR), releaseHours: Math.round(C.FINAL_WINDOW_MS / C.HOUR), serviceFee: `${C.COMMISSION_BPS / 100}%` },
      bodyClass: 'page-home',
      pageCss: ['home'],
    });
  } catch (error) {
    next(error);
  }
};

exports.detail = async (req, res, next) => {
  try {
    const { rows: [listing] } = await db.query(
      `SELECT s.id,s.title,s.description,s.plan_price,s.original_price,s.currency,s.approval_mode,
              s.created_at,s.total_seats,s.ownership_type,s.sharing_method,s.billing_period,p.name AS plan_name,
              CASE WHEN s.ownership_type='official' THEN 'SplitRush Official Store' ELSE u.full_name END AS host_name,
              CASE WHEN s.ownership_type='official' THEN 'verified' ELSE op.verification_status END AS verification_status,
              sv.name AS service_name,sv.logo_path,cat.name AS category_name,
              GREATEST(0, s.total_seats - (
                (SELECT count(*) FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($1))
                + (SELECT count(*) FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($2))
              )) AS available_seats
         FROM subscriptions s
         JOIN services sv ON sv.id=s.service_id
         LEFT JOIN categories cat ON cat.id=sv.category_id
         LEFT JOIN subscription_plans p ON p.id=s.plan_id
         LEFT JOIN users u ON u.id=s.owner_id
         LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
        WHERE s.id=$3 AND s.status='active' AND s.approval_status='approved'
          AND sv.status='active' AND sv.eligibility_status='approved'
          AND (p.id IS NULL OR p.status='active')
        AND (s.sharing_method NOT IN ('credentials','invite_link') OR EXISTS (SELECT 1 FROM subscription_credentials sc WHERE sc.subscription_id = s.id))`,
      [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION, req.params.id]);
    if (!listing) {
      return res.status(404).render('pages/listing-detail', {
        title: 'Listing not found | SplitRush',
        listing: null,
        user: req.user || null,
        pageCss: ['landing'],
      });
    }
    res.render('pages/listing-detail', {
      title: `${listing.title} | SplitRush`,
      listing,
      user: req.user || null,
      pageCss: ['landing'],
    });
  } catch (error) {
    next(error);
  }
};



// Exported for tests.
exports.toOffer = toOffer;

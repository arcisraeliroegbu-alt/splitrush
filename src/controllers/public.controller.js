const db = require('../config/database');
const C = require('../config/constants');

exports.landing = async (req, res, next) => {
  try {
    const search = String(req.query.search || req.query.category || '').trim();
    const params = [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION];
    const searchClause = search
      ? `AND (lower(s.title) LIKE lower($3) OR lower(sv.name) LIKE lower($3))`
      : '';
    if (search) params.push(`%${search}%`);
    const { rows: listings } = await db.query(
      `SELECT s.id, s.title, s.plan_price, s.currency, s.approval_mode, s.created_at,
              s.total_seats, sv.name AS service_name,
              u.full_name AS host_name, op.verification_status,
              s.total_seats - (
                (SELECT count(*) FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($1))
                + (SELECT count(*) FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($2))
              ) AS available_seats,
              (SELECT count(*) FROM memberships m
                WHERE m.subscription_id=s.id AND m.status='closed'
                  AND m.created_at >= now() - interval '30 days') AS completed_joins_30d
         FROM subscriptions s
         JOIN services sv ON sv.id=s.service_id
         JOIN users u ON u.id=s.owner_id
         LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
        WHERE s.status='active' AND sv.eligibility_status='approved'
          ${searchClause}
        ORDER BY (SELECT count(*) FROM memberships m
                    WHERE m.subscription_id=s.id AND m.status='closed'
                      AND m.created_at >= now() - interval '30 days') DESC,
                 s.created_at DESC LIMIT 50`,
      params);
    res.render('pages/landing', {
      title: 'SplitRush | Share subscriptions, save money',
      listings,
      search,
      pageCss: ['landing', 'auth'],
    });
  } catch (error) {
    next(error);
  }
};

exports.detail = async (req, res, next) => {
  try {
    const { rows: [listing] } = await db.query(
      `SELECT s.id, s.title, s.description, s.plan_price, s.currency, s.approval_mode,
              s.created_at, s.total_seats, u.full_name AS host_name,
              sv.name AS service_name,
              s.total_seats - (
                (SELECT count(*) FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($1))
                + (SELECT count(*) FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($2))
              ) AS available_seats
         FROM subscriptions s
         JOIN services sv ON sv.id=s.service_id
         JOIN users u ON u.id=s.owner_id
        WHERE s.id=$3 AND s.status='active' AND sv.eligibility_status='approved'`,
      [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION, req.params.id]);
    if (!listing) {
      return res.status(404).render('pages/listing-detail', {
        title: 'Listing not found | SplitRush',
        listing: null,
        pageCss: ['landing'],
      });
    }
    res.render('pages/listing-detail', {
      title: `${listing.title} | SplitRush`,
      listing,
      pageCss: ['landing'],
    });
  } catch (error) {
    next(error);
  }
};



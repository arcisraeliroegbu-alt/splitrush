// Listings and joining. Only the server decides prices, seats and eligibility.
const db = require('../config/database');
const C = require('../config/constants');
const { AppError, asyncHandler } = require('../utils/errors');
const pricing = require('../services/pricingService');
const seats = require('../services/seatService');
const payments = require('../services/paymentService');
const trust = require('../services/trustService');

const AVAILABLE_SQL = `s.total_seats - (
  (SELECT count(*) FROM memberships m WHERE m.subscription_id = s.id AND m.status = ANY($1))
  + (SELECT count(*) FROM seat_reservations r WHERE r.subscription_id = s.id AND r.status = ANY($2))) AS available_seats`;

// Only services that passed the provider-terms review are shown (launch gate, spec section 3).
exports.listServices = asyncHandler(async (req, res) => {
  const { rows } = await db.query(`SELECT id, name FROM services WHERE eligibility_status = 'approved' ORDER BY name`);
  res.json(rows);
});

exports.list = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT s.id, s.title, s.description, s.plan_price, s.currency, s.approval_mode,
            s.created_at, s.total_seats, s.owner_id, u.full_name AS host_name,
            op.verification_status, sv.name AS service_name, ${AVAILABLE_SQL}
       FROM subscriptions s JOIN services sv ON sv.id = s.service_id
       JOIN users u ON u.id = s.owner_id
       LEFT JOIN owner_profiles op ON op.user_id = s.owner_id
      WHERE s.status = 'active' AND sv.eligibility_status = 'approved' ORDER BY s.created_at DESC LIMIT 50`, [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION]);
  res.json(rows); // available_seats is display-only; the server re-checks under a lock at purchase time
});

exports.get = asyncHandler(async (req, res) => {
  const { rows: [s] } = await db.query(
    `SELECT s.id, s.title, s.description, s.plan_price, s.currency, s.approval_mode,
            s.status, s.created_at, s.total_seats, s.owner_id, u.full_name AS host_name,
            op.verification_status, sv.name AS service_name, ${AVAILABLE_SQL}
       FROM subscriptions s JOIN services sv ON sv.id = s.service_id
       JOIN users u ON u.id = s.owner_id
       LEFT JOIN owner_profiles op ON op.user_id = s.owner_id
      WHERE s.id = $3`, [C.LIVE_MEMBERSHIP, C.LIVE_RESERVATION, req.params.id]);
  if (!s) throw new AppError(404, 'Listing not found');
  res.json(s);
});

exports.create = asyncHandler(async (req, res) => {
  const b = req.body;
  const { rows: [profile] } = await db.query('SELECT * FROM owner_profiles WHERE user_id = $1', [req.user.id]);
  if (!profile) throw new AppError(403, 'Only sharers can create listings');
  trust.assertCanSell(profile.trust_tier);
  const { rows: [svc] } = await db.query('SELECT eligibility_status FROM services WHERE id = $1', [b.serviceId]);
  if (!svc || svc.eligibility_status !== 'approved') throw new AppError(422, 'This service is not approved for listings', 'SERVICE_NOT_APPROVED');
  await pricing.assertPriceAllowed(b.planPrice);
  // New-tier sharers have a seat cap across all their listings.
  const limits = await trust.getLimits(db, req.user.id);
  const { rows: [t] } = await db.query(`SELECT COALESCE(sum(total_seats),0) AS n FROM subscriptions WHERE owner_id = $1 AND status IN ('active','pending_review')`, [req.user.id]);
  if (t.n + b.totalSeats > limits.seatCap) throw new AppError(422, `Your account tier allows at most ${limits.seatCap} seats in total`, 'SEAT_CAP');
  // Listings go live only when the sharer is verified; otherwise they wait for review.
  const status = profile.verification_status === 'verified' ? 'active' : 'pending_review';
  const { rows: [s] } = await db.query(
    `INSERT INTO subscriptions(owner_id, service_id, title, description, plan_price, total_seats, approval_mode, status, provider_attestation_at, access_instructions)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), $9) RETURNING *`,
    [req.user.id, b.serviceId, b.title, b.description || null, b.planPrice, b.totalSeats, b.approvalMode, status, b.accessInstructions || null]);
  res.status(201).json(s);
});

exports.update = asyncHandler(async (req, res) => {
  const b = req.body;
  const { rows: [s] } = await db.query('SELECT * FROM subscriptions WHERE id = $1', [req.params.id]);
  if (!s || (s.owner_id !== req.user.id && req.user.role !== 'admin')) throw new AppError(404, 'Listing not found'); // ownership check
  if (b.planPrice !== undefined) await pricing.assertPriceAllowed(b.planPrice);
  const { rows: [t] } = await db.query(
    `SELECT (SELECT count(*) FROM memberships WHERE subscription_id = $1 AND status = ANY($2)) AS taken`, [s.id, C.LIVE_MEMBERSHIP]);
  if (b.totalSeats !== undefined && b.totalSeats < t.taken) throw new AppError(422, 'Cannot reduce seats below the number already sold');
  if (b.status === 'active' && s.status === 'pending_review' && req.user.role !== 'admin') throw new AppError(403, 'Only an admin can activate a listing under review');
  const { rows: [u] } = await db.query(
    `UPDATE subscriptions SET title = COALESCE($2,title), description = COALESCE($3,description), plan_price = COALESCE($4,plan_price),
            total_seats = COALESCE($5,total_seats), status = COALESCE($6,status), updated_at = now() WHERE id = $1 RETURNING *`,
    [s.id, b.title, b.description, b.planPrice, b.totalSeats, b.status]);
  res.json(u); // a price change only affects FUTURE purchases; existing payments are untouched
});

// Automatic listings go straight to checkout; manual listings create a request first (no payment yet).
exports.join = asyncHandler(async (req, res) => {
  const { rows: [s] } = await db.query('SELECT approval_mode FROM subscriptions WHERE id = $1', [req.params.id]);
  if (!s) throw new AppError(404, 'Listing not found');
  if (s.approval_mode === 'manual') return res.status(202).json(await seats.createJoinRequest(req.user.id, req.params.id));
  res.status(201).json(await payments.startCheckout({ userId: req.user.id, subscriptionId: req.params.id }));
});

exports.approveRequest = asyncHandler(async (req, res) => res.json(await seats.approveJoinRequest(req.user.id, req.params.id)));
exports.rejectRequest = asyncHandler(async (req, res) => res.json(await seats.rejectJoinRequest(req.user.id, req.params.id)));

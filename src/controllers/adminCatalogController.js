const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');
const { audit } = require('../utils/audit');
const uploads = require('../middleware/uploads');

const slugify = (value) => String(value).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

exports.listCategories = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT c.*, count(DISTINCT sv.id)::int AS service_count
       FROM categories c LEFT JOIN services sv ON sv.category_id = c.id
      GROUP BY c.id ORDER BY c.name`);
  res.json(rows);
});

exports.createCategory = asyncHandler(async (req, res) => {
  const { name, description } = req.body;
  const slug = slugify(req.body.slug || name);
  if (!slug) throw new AppError(422, 'Enter a category name that includes letters or numbers');
  const { rows: [category] } = await db.query(
    `INSERT INTO categories(name, slug, description) VALUES ($1,$2,$3) RETURNING *`,
    [name.trim(), slug, description || null]);
  await audit(db, { userId: req.user.id, action: 'category.create', entityType: 'category', entityId: category.id });
  res.status(201).json(category);
});

exports.updateCategory = asyncHandler(async (req, res) => {
  const b = req.body;
  const slug = b.slug !== undefined ? slugify(b.slug) : undefined;
  if (slug === '') throw new AppError(422, 'Enter a category slug that includes letters or numbers');
  const { rows: [category] } = await db.query(
    `UPDATE categories SET name = COALESCE($2,name), slug = COALESCE($3,slug),
            description = COALESCE($4,description), status = COALESCE($5,status), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [req.params.id, b.name && b.name.trim(), slug, b.description, b.status]);
  if (!category) throw new AppError(404, 'Category not found');
  await audit(db, { userId: req.user.id, action: 'category.update', entityType: 'category', entityId: category.id });
  res.json(category);
});

exports.uploadCategoryIcon = asyncHandler(async (req, res) => {
  const file = await uploads.storeUploadedFile(req.file, 'categoryIcon');
  try {
    const { rows: [category] } = await db.query(
      'UPDATE categories SET icon_path = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [req.params.id, file.publicPath]);
    if (!category) throw new AppError(404, 'Category not found');
    await audit(db, { userId: req.user.id, action: 'category.icon_upload', entityType: 'category', entityId: category.id });
    res.json(category);
  } catch (error) {
    await uploads.removeUploadedFile('categoryIcon', file.storageKey);
    throw error;
  }
});

exports.listServices = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT sv.*, c.name AS category_name,
            count(DISTINCT p.id)::int AS plan_count,
            count(DISTINCT s.id)::int AS listing_count
       FROM services sv
       LEFT JOIN categories c ON c.id = sv.category_id
       LEFT JOIN subscription_plans p ON p.service_id = sv.id
       LEFT JOIN subscriptions s ON s.service_id = sv.id
      GROUP BY sv.id, c.name ORDER BY sv.name`);
  res.json(rows);
});

exports.createService = asyncHandler(async (req, res) => {
  const b = req.body;
  const slug = slugify(b.slug || b.name);
  if (!slug) throw new AppError(422, 'Enter a service name that includes letters or numbers');
  const { rows: [service] } = await db.query(
    `INSERT INTO services(name, slug, description, category_id, sharing_rules)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [b.name.trim(), slug, b.description || null, b.categoryId || null, b.sharingRules || null]);
  await audit(db, { userId: req.user.id, action: 'service.create', entityType: 'service', entityId: service.id });
  res.status(201).json(service);
});

exports.updateService = asyncHandler(async (req, res) => {
  const b = req.body;
  const slug = b.slug !== undefined ? slugify(b.slug) : undefined;
  if (slug === '') throw new AppError(422, 'Enter a service slug that includes letters or numbers');
  const { rows: [service] } = await db.query(
    `UPDATE services SET name = COALESCE($2,name), slug = COALESCE($3,slug),
            description = COALESCE($4,description), category_id = COALESCE($5,category_id),
            sharing_rules = COALESCE($6,sharing_rules), status = COALESCE($7,status), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [req.params.id, b.name && b.name.trim(), slug, b.description, b.categoryId, b.sharingRules, b.status]);
  if (!service) throw new AppError(404, 'Service not found');
  await audit(db, { userId: req.user.id, action: 'service.update', entityType: 'service', entityId: service.id });
  res.json(service);
});

exports.uploadServiceLogo = asyncHandler(async (req, res) => {
  const file = await uploads.storeUploadedFile(req.file, 'serviceLogo');
  try {
    const { rows: [service] } = await db.query(
      'UPDATE services SET logo_path = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [req.params.id, file.publicPath]);
    if (!service) throw new AppError(404, 'Service not found');
    await audit(db, { userId: req.user.id, action: 'service.logo_upload', entityType: 'service', entityId: service.id });
    res.json(service);
  } catch (error) {
    await uploads.removeUploadedFile('serviceLogo', file.storageKey);
    throw error;
  }
});

// A plan may only offer access methods its service's terms review approved.
async function assertPlanMethods(serviceId, methods) {
  const { serviceAllows, LABEL } = require('../utils/accessMethods');
  const { rows: [service] } = await db.query(
    'SELECT invitation_sharing_allowed, credential_sharing_allowed, invite_link_sharing_allowed FROM services WHERE id = $1',
    [serviceId]);
  if (!service) throw new AppError(404, 'Service not found');
  const refused = methods.find((m) => !serviceAllows(service, m));
  if (refused) throw new AppError(422, `The service terms have not approved "${LABEL[refused]}"`);
}

exports.listPlans = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT p.*, sv.name AS service_name, sv.eligibility_status, sv.status AS service_status
       FROM subscription_plans p JOIN services sv ON sv.id = p.service_id
      ORDER BY sv.name, p.name`);
  res.json(rows);
});

exports.createPlan = asyncHandler(async (req, res) => {
  const b = req.body;
  await assertPlanMethods(b.serviceId, b.sharingMethods);
  const { rows: [plan] } = await db.query(
    `INSERT INTO subscription_plans(service_id,name,description,billing_period,duration_days,max_member_seats,sharing_methods,restrictions,original_price,region)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [b.serviceId, b.name.trim(), b.description || null, b.billingPeriod, b.durationDays,
      b.maxMemberSeats, b.sharingMethods, b.restrictions || null, b.originalPrice || null, b.region || null]);
  await audit(db, { userId: req.user.id, action: 'plan.create', entityType: 'subscription_plan', entityId: plan.id });
  res.status(201).json(plan);
});

exports.updatePlan = asyncHandler(async (req, res) => {
  const b = req.body;
  const { rows: [current] } = await db.query('SELECT * FROM subscription_plans WHERE id = $1', [req.params.id]);
  if (!current) throw new AppError(404, 'Plan not found');
  const methods = b.sharingMethods === undefined ? current.sharing_methods : b.sharingMethods;
  await assertPlanMethods(current.service_id, methods);
  if (b.maxMemberSeats !== undefined) {
    const { rows: [taken] } = await db.query(
      `SELECT count(*)::int AS seats FROM subscriptions s
        JOIN memberships m ON m.subscription_id = s.id
       WHERE s.plan_id = $1 AND m.status = ANY($2)`, [current.id, ['pending_invitation','active','disputed']]);
    if (b.maxMemberSeats < taken.seats) throw new AppError(422, 'Plan capacity cannot be below seats already in use');
  }
  const { rows: [plan] } = await db.query(
    `UPDATE subscription_plans SET name = COALESCE($2,name), description = COALESCE($3,description),
            billing_period = COALESCE($4,billing_period), duration_days = COALESCE($5,duration_days),
            max_member_seats = COALESCE($6,max_member_seats),
            sharing_methods = COALESCE($7,sharing_methods), restrictions = COALESCE($8,restrictions),
            status = COALESCE($9,status), original_price = COALESCE($10,original_price), region = COALESCE($11,region), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [current.id, b.name && b.name.trim(), b.description, b.billingPeriod, b.durationDays,
      b.maxMemberSeats, b.sharingMethods, b.restrictions, b.status, b.originalPrice, b.region]);
  // Existing listings keep their price snapshot; a plan change never re-prices sold or live seats.
  await audit(db, { userId: req.user.id, action: 'plan.update', entityType: 'subscription_plan', entityId: plan.id });
  res.json(plan);
});

// ---- Deleting (Admin → Services / Categories / Plans) ---------------------------------------------
// Only records nothing else points at are deleted; anything in use is refused with the reason, and
// the admin sets it inactive instead (the existing soft "off" switch). Nothing cascades: plans,
// listings, payments and terms reviews are never removed as a side effect. The row is locked first
// so a plan or listing can't be attached while the check runs.
const path = require('path');

function inUse(what, parts, instead) {
  const list = parts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  if (!list.length) return;
  throw new AppError(409, `This ${what} can't be deleted: it has ${list.join(', ')}. ${instead}`, 'IN_USE');
}

exports.deleteCategory = asyncHandler(async (req, res) => {
  const deleted = await db.withTransaction(async (c) => {
    const { rows: [category] } = await c.query('SELECT * FROM categories WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!category) throw new AppError(404, 'Category not found');
    const { rows: [n] } = await c.query('SELECT count(*)::int AS services FROM services WHERE category_id=$1', [category.id]);
    inUse('category', [[n.services, 'service', 'services']], 'Move those services to another category, or set this one inactive.');
    await c.query('DELETE FROM categories WHERE id=$1', [category.id]);
    await audit(c, { userId: req.user.id, action: 'category.delete', entityType: 'category', entityId: category.id, details: { name: category.name, slug: category.slug } });
    return category;
  });
  if (deleted.icon_path) await uploads.removeUploadedFile('categoryIcon', path.basename(deleted.icon_path)).catch(() => {});
  res.json({ deleted: true, id: deleted.id });
});

exports.deleteService = asyncHandler(async (req, res) => {
  const deleted = await db.withTransaction(async (c) => {
    const { rows: [service] } = await c.query('SELECT * FROM services WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!service) throw new AppError(404, 'Service not found');
    const { rows: [n] } = await c.query(
      `SELECT (SELECT count(*)::int FROM subscription_plans WHERE service_id=$1) AS plans,
              (SELECT count(*)::int FROM subscriptions WHERE service_id=$1) AS listings,
              (SELECT count(*)::int FROM service_reviews WHERE service_id=$1) AS reviews`, [service.id]);
    inUse('service', [[n.plans, 'plan', 'plans'], [n.listings, 'listing', 'listings'], [n.reviews, 'terms review on record', 'terms reviews on record']],
      'Set it inactive instead.');
    await c.query('DELETE FROM services WHERE id=$1', [service.id]);
    await audit(c, { userId: req.user.id, action: 'service.delete', entityType: 'service', entityId: service.id, details: { name: service.name, slug: service.slug } });
    return service;
  });
  if (deleted.logo_path) await uploads.removeUploadedFile('serviceLogo', path.basename(deleted.logo_path)).catch(() => {});
  res.json({ deleted: true, id: deleted.id });
});

exports.deletePlan = asyncHandler(async (req, res) => {
  const deleted = await db.withTransaction(async (c) => {
    const { rows: [plan] } = await c.query('SELECT * FROM subscription_plans WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!plan) throw new AppError(404, 'Plan not found');
    // Any listing (open or closed) keeps its plan for its price history, so those plans stay.
    const { rows: [n] } = await c.query('SELECT count(*)::int AS listings FROM subscriptions WHERE plan_id=$1', [plan.id]);
    inUse('plan', [[n.listings, 'listing', 'listings']], 'Set it inactive instead.');
    await c.query('DELETE FROM subscription_plans WHERE id=$1', [plan.id]);
    await audit(c, { userId: req.user.id, action: 'plan.delete', entityType: 'subscription_plan', entityId: plan.id, details: { name: plan.name, serviceId: plan.service_id } });
    return plan;
  });
  res.json({ deleted: true, id: deleted.id });
});

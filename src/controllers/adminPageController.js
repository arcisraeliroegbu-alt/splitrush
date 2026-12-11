const db = require('../config/database');
const { asyncHandler } = require('../utils/errors');
const pricing = require('../services/pricingService');
const { getAll } = require('../config/settings');

function render(view, activePage) {
  return asyncHandler(async (req, res) => {
    let data = {};
    if (view === 'dashboard') {
      const { rows: [metrics] } = await db.query(
        `SELECT (SELECT count(*)::int FROM users WHERE role='user') AS total_members,
                (SELECT count(*)::int FROM users WHERE role='user' AND account_status='active') AS active_members,
                (SELECT count(*)::int FROM subscriptions) AS total_listings,
                (SELECT count(*)::int FROM subscriptions WHERE status='active' AND approval_status='approved') AS published_listings,
                (SELECT count(*)::int FROM subscriptions WHERE approval_status IN ('pending','changes_requested')) AS pending_approvals,
                (SELECT count(*)::int FROM payments) AS total_orders,
                (SELECT count(*)::int FROM payments WHERE status IN ('successful','partially_refunded')) AS successful_orders,
                (SELECT COALESCE(sum(amount),0) FROM payments WHERE status IN ('successful','partially_refunded')) AS gross_revenue_kobo`);
      const { rows: recentOrders } = await db.query(
        `SELECT p.id,p.amount,p.currency,p.status,p.created_at,u.full_name,s.title
           FROM payments p JOIN users u ON u.id=p.user_id
           JOIN subscriptions s ON s.id=p.subscription_id
          ORDER BY p.created_at DESC LIMIT 8`);
      data = { metrics, recentOrders };
    } else if (view === 'services') {
      const [{ rows: services }, { rows: categories }] = await Promise.all([
        db.query(
          `SELECT sv.*,c.name AS category_name,
                  (SELECT count(*)::int FROM subscription_plans p WHERE p.service_id=sv.id) AS plan_count,
                  (SELECT count(*)::int FROM subscriptions s WHERE s.service_id=sv.id) AS listing_count
             FROM services sv LEFT JOIN categories c ON c.id=sv.category_id ORDER BY sv.name`),
        db.query(`SELECT id,name FROM categories WHERE status='active' ORDER BY name`),
      ]);
      data = { services, categories };
    } else if (view === 'categories') {
      const { rows: categories } = await db.query(
        `SELECT c.*,(SELECT count(*)::int FROM services s WHERE s.category_id=c.id) AS service_count
           FROM categories c ORDER BY c.name`);
      data = { categories };
    } else if (view === 'settings') {
      const [values, { rows }] = await Promise.all([
        getAll(),
        db.query(`SELECT ps.key, ps.updated_at, u.full_name AS admin_name FROM platform_settings ps LEFT JOIN users u ON u.id = ps.updated_by`),
      ]);
      data = { values, meta: Object.fromEntries(rows.map((r) => [r.key, r])) };
    } else if (view === 'plans') {
      const [{ rows: plans }, { rows: services }] = await Promise.all([
        db.query(
          `SELECT p.*,s.name AS service_name,s.status AS service_status,s.eligibility_status,
                  (SELECT count(*)::int FROM subscriptions l WHERE l.plan_id=p.id) AS listing_count
             FROM subscription_plans p JOIN services s ON s.id=p.service_id ORDER BY s.name,p.name`),
        db.query(`SELECT id,name FROM services ORDER BY name`),
      ]);
      data = { plans, services };
    } else if (view === 'listings') {
      const [{ rows: listings }, { rows: services }, { rows: plans }] = await Promise.all([
        db.query(
          `SELECT s.*,sv.name AS service_name,p.name AS plan_name,
                  COALESCE(u.full_name,'SplitRush Official Store') AS owner_name,
                  (SELECT count(*)::int FROM memberships m WHERE m.subscription_id=s.id AND m.status=ANY($1)) AS occupied_seats,
                  (SELECT count(*)::int FROM seat_reservations r WHERE r.subscription_id=s.id AND r.status=ANY($2)) AS reserved_seats,
                  EXISTS (SELECT 1 FROM subscription_credentials sc WHERE sc.subscription_id=s.id) AS has_access_details
             FROM subscriptions s JOIN services sv ON sv.id=s.service_id
             LEFT JOIN subscription_plans p ON p.id=s.plan_id LEFT JOIN users u ON u.id=s.owner_id
            ORDER BY s.created_at DESC LIMIT 150`,
          [['pending_invitation','active','disputed'],['active','pending_payment_hold']]),
        db.query(`SELECT id,name FROM services WHERE status='active' AND eligibility_status='approved' ORDER BY name`),
        db.query(
          `SELECT p.id,p.service_id,p.name,p.original_price,p.max_member_seats,p.region,s.name AS service_name
             FROM subscription_plans p
             JOIN services s ON s.id=p.service_id
            WHERE p.status='active' AND s.status='active' AND s.eligibility_status='approved'
            ORDER BY s.name,p.name`),
      ]);
      data = { listings, services, plans, profitLimits: await pricing.profitLimits() };
    } else if (view === 'approvals') {
      const { rows: listings } = await db.query(
        `SELECT s.*,sv.name AS service_name,p.name AS plan_name,u.full_name AS owner_name,u.email AS owner_email,
                op.verification_status,
                (SELECT count(*)::int FROM listing_evidence e WHERE e.subscription_id=s.id) AS evidence_count
           FROM subscriptions s JOIN services sv ON sv.id=s.service_id
           LEFT JOIN subscription_plans p ON p.id=s.plan_id LEFT JOIN users u ON u.id=s.owner_id
           LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
          WHERE s.approval_status IN ('pending','changes_requested') ORDER BY s.created_at ASC LIMIT 150`);
      data = { listings };
    } else if (view === 'members') {
      const { rows: members } = await db.query(
        `SELECT u.id,u.full_name,u.email,u.username,u.account_status,u.email_verified,
                u.suspension_reason,u.created_at,op.verification_status,op.trust_tier,
                (SELECT count(*)::int FROM subscriptions s WHERE s.owner_id=u.id) AS listing_count,
                (SELECT count(*)::int FROM memberships m WHERE m.user_id=u.id) AS membership_count
           FROM users u LEFT JOIN owner_profiles op ON op.user_id=u.id
          WHERE u.role='user' ORDER BY u.created_at DESC LIMIT 200`);
      data = { members };
    } else if (view === 'orders') {
      const { rows: orders } = await db.query(
        `SELECT p.id,p.flutterwave_reference,p.user_id,p.subscription_id,p.membership_id,p.purpose,
                p.amount,p.currency,p.status,p.payment_method,p.created_at,p.verified_at,p.needs_manual_review,
                u.full_name AS member_name,u.email AS member_email,s.title AS listing_title,
                s.ownership_type,s.sharing_method,sv.name AS service_name,
                m.status AS membership_status,m.fulfilment_status
           FROM payments p JOIN users u ON u.id=p.user_id
           JOIN subscriptions s ON s.id=p.subscription_id JOIN services sv ON sv.id=s.service_id
           LEFT JOIN memberships m ON m.id=p.membership_id
          ORDER BY p.created_at DESC LIMIT 250`);
      data = { orders };
    } else if (view === 'transactions') {
      const { rows: transactions } = await db.query(
        `SELECT id,transaction_type,reference_type,reference_id,debit_account,credit_account,amount,currency,created_at
           FROM financial_ledger ORDER BY created_at DESC,id DESC LIMIT 300`);
      data = { transactions };
    }

    res.set('Cache-Control', 'private, no-store');
    res.render(`admin/${view}`, {
      title: `Admin | ${view.charAt(0).toUpperCase()}${view.slice(1)} | SplitRush`,
      activePage,
      user: req.user,
      ...data,
    });
  });
}

exports.dashboard = render('dashboard', 'dashboard');
exports.services = render('services', 'services');
exports.categories = render('categories', 'categories');
exports.plans = render('plans', 'plans');
exports.listings = render('listings', 'listings');
exports.approvals = render('approvals', 'approvals');
exports.members = render('members', 'members');
exports.orders = render('orders', 'orders');
exports.transactions = render('transactions', 'transactions');
exports.settings = render('settings', 'settings');
// Contact form inbox (design/FOOTER.md §12): new messages first. Text is escaped by EJS (<%= %>).
exports.messages = asyncHandler(async (req, res) => {
  const messages = await require('../services/contactService').list();
  res.set('Cache-Control', 'private, no-store');
  res.render('admin/messages', { title: 'Admin | Messages | SplitRush', activePage: 'messages', user: req.user, messages });
});

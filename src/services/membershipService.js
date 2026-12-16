// Membership lifecycle: activation after VERIFIED payment, access delivery (the 30 days start here),
// access confirmation (by the joiner, or after 72h of silence), problem reports with a 24h fix
// window, the joiner's choice afterwards (wait / leave with a refund / SplitRush case), grouped
// reports, renewal extension and expiry. All money amounts are computed here or in refundService.
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { refundForHours } = require('../utils/money');
const ledger = require('./ledgerService');
const trust = require('./trustService');
const refunds = require('./refundService');
const { notify, notifyAdmins } = require('./notificationService');
const { audit } = require('../utils/audit');
const { isSecretMethod } = require('../utils/accessMethods');
const site = require('../config/site');
const { whatsappDigits, whatsappLink } = require('../utils/phone');

const DAY = 24 * C.HOUR;
const REASON_LABEL = {
  never_received: 'never received access',
  invite_missing: 'the invite did not arrive',
  login_wrong: 'the login details do not work',
  lost_access: 'they lost access',
  wrong_plan: 'it is the wrong plan or service',
  other: 'there is a problem with access',
};

// Creates the protected-funds record + ledger entries for one paid period.
async function createProtectedFunds(client, { payment, membershipId, ownerId, periodStart, periodEnd }) {
  const isOfficial = !ownerId;
  if (isOfficial && (payment.owner_earning !== 0 || payment.platform_fee !== payment.amount)) {
    throw new AppError(500, 'Official listing payment allocation is invalid');
  }
  const limits = isOfficial ? { holdbackDays: 0 } : await trust.getLimits(client, ownerId);
  const releaseAt = isOfficial
    ? new Date()
    : new Date(+periodEnd + C.FINAL_WINDOW_MS + limits.holdbackDays * DAY);
  await client.query(
    `INSERT INTO protected_funds(payment_id,membership_id,owner_id,gross_amount,platform_fee,owner_amount,
            currency,status,period_start,period_end,release_eligible_at,released_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [payment.id, membershipId, ownerId, payment.amount, payment.platform_fee, payment.owner_earning,
      payment.currency, isOfficial ? 'released' : 'protected', periodStart, periodEnd, releaseAt, isOfficial ? new Date() : null]);
  const R = C.ACCOUNTS;
  if (payment.owner_earning > 0) {
    await ledger.record(client, { type: 'earning_held', refType: 'payment', refId: payment.id, from: R.HELD, to: R.SHARER_PAYABLE, amount: payment.owner_earning, currency: payment.currency });
  }
  if (payment.platform_fee > 0) {
    await ledger.record(client, { type: 'commission', refType: 'payment', refId: payment.id, from: R.HELD, to: R.PLATFORM_REVENUE, amount: payment.platform_fee, currency: payment.currency });
  }
  if (isOfficial) return;
  await client.query(`INSERT INTO wallets(user_id,currency) VALUES ($1,'NGN') ON CONFLICT(user_id) DO NOTHING`, [ownerId]);
  await client.query(
    `UPDATE wallets SET pending_balance=pending_balance+$2,updated_at=now() WHERE user_id=$1`,
    [ownerId, payment.owner_earning]);
  await client.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description,balance_type)
     VALUES ((SELECT id FROM wallets WHERE user_id=$1),$1,'earning_pending',$2,'NGN','pending',$3,'payment',$4,'Sharer earning on hold','earnings')
     ON CONFLICT(reference) DO NOTHING`,
    [ownerId, payment.owner_earning, `EARN-PENDING-${payment.id}`, payment.id]);
}

async function durationDays(client, subscriptionId) {
  const { rows: [s] } = await client.query(
    `SELECT COALESCE(p.duration_days,30) AS d FROM subscriptions s LEFT JOIN subscription_plans p ON p.id=s.plan_id WHERE s.id=$1`,
    [subscriptionId]);
  return Number(s ? s.d : 30);
}

// Access was delivered: the joiner's 30 days start now, and the sharer's held earning for this
// payment moves by the same amount (release = new period end + 48h, + holdback for new sharers).
async function startPeriodAtDelivery(c, m, deliveredAt = new Date()) {
  const end = new Date(+deliveredAt + (await durationDays(c, m.subscription_id)) * DAY);
  await c.query(
    `UPDATE memberships SET delivered_at=$2,start_date=$2,end_date=$3,status='active',fulfilment_status='invited',
            invitation_sent_at=COALESCE(invitation_sent_at,$2),updated_at=now() WHERE id=$1`,
    [m.id, deliveredAt, end]);
  await c.query(
    `UPDATE protected_funds SET period_start=$2, period_end=$3,
            release_eligible_at = release_eligible_at + ($3::timestamptz - period_end)
      WHERE membership_id=$1 AND payment_id=$4`,
    [m.id, deliveredAt, end, m.payment_id]);
  return end;
}

// Called ONLY from the verified-payment path. Turns a reservation into a membership.
async function activateFromPayment(client, payment, reservationId) {
  const { rows: [sub] } = await client.query(
    `SELECT s.owner_id,s.ownership_type,s.sharing_method,s.title,COALESCE(p.duration_days,30) AS duration_days,
            EXISTS (SELECT 1 FROM subscription_credentials sc WHERE sc.subscription_id=s.id) AS credentials_ready
       FROM subscriptions s LEFT JOIN subscription_plans p ON p.id=s.plan_id WHERE s.id=$1`,
    [payment.subscription_id]);
  const { rows: [joiner] } = await client.query('SELECT email FROM users WHERE id=$1', [payment.user_id]);
  const now = new Date();
  // Provisional dates; for invites they are replaced when the sharer delivers.
  const end = new Date(+now + Number(sub.duration_days) * DAY);
  const instant = isSecretMethod(sub.sharing_method) && sub.credentials_ready;   // login or invite link already saved
  const inviteEmail = sub.sharing_method === 'invitation' ? (payment.invite_email || joiner.email) : null;
  const { rows: [m] } = await client.query(
    `INSERT INTO memberships(subscription_id,user_id,sharer_id,payment_id,status,fulfilment_status,
            start_date,end_date,invitation_deadline,delivered_at,invitation_sent_at,invite_email)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11) RETURNING *`,
    [payment.subscription_id, payment.user_id, sub.owner_id, payment.id,
      instant ? 'active' : 'pending_invitation', instant ? 'invited' : 'awaiting_invitation',
      now, end, new Date(+now + C.INVITATION_DEADLINE_MS), instant ? now : null, inviteEmail]);
  await client.query('UPDATE payments SET membership_id = $2 WHERE id = $1', [payment.id, m.id]);
  await client.query(`UPDATE seat_reservations SET status = 'converted' WHERE id = $1`, [reservationId]);
  await client.query(`UPDATE join_requests SET status = 'paid' WHERE reservation_id = $1`, [reservationId]);
  if (sub.sharing_method === 'invitation') await client.query('INSERT INTO invitations(membership_id) VALUES ($1)', [m.id]);
  await createProtectedFunds(client, { payment, membershipId: m.id, ownerId: sub.owner_id, periodStart: now, periodEnd: end });
  if (sub.owner_id) {
    await notify(client, sub.owner_id, 'invite_required', instant
      ? `New member on "${sub.title}". They can see the ${sub.sharing_method === 'invite_link' ? 'invite link' : 'login details'} you saved.`
      : `Payment received for "${sub.title}". Invite ${inviteEmail || 'the member'} within 12 hours, then mark the invite as sent.`,
    { membershipId: m.id });
  }
  await notify(client, payment.user_id, 'payment_success',
    instant ? `Payment verified. Your ${sub.sharing_method === 'invite_link' ? 'invite link' : 'login details'} for "${sub.title}" ${sub.sharing_method === 'invite_link' ? 'is' : 'are'} ready in My subs.`
      : `Payment verified. The host has 12 hours to send your invite for "${sub.title}".`,
    { membershipId: m.id });
  return m;
}

// Extends an existing membership after a VERIFIED renewal payment (clicking Renew alone never does this).
// Renewed early: the new period starts right after the current one. Renewed after expiry: it starts now.
async function extendFromRenewal(client, payment, reservationId) {
  const { rows: [ro] } = await client.query('SELECT * FROM renewal_orders WHERE id = $1 FOR UPDATE', [payment.renewal_order_id]);
  const { rows: [m] } = await client.query(
    `SELECT m.*,COALESCE(sp.duration_days,30) AS duration_days FROM memberships m
       JOIN subscriptions s ON s.id=m.subscription_id LEFT JOIN subscription_plans sp ON sp.id=s.plan_id
      WHERE m.id=$1 FOR UPDATE OF m`, [ro.membership_id]);
  const now = new Date();
  const live = new Date(m.end_date) > now;
  const periodStart = live ? new Date(m.end_date) : now;
  const periodEnd = new Date(+periodStart + Number(m.duration_days) * DAY);
  await client.query(
    `UPDATE memberships SET end_date = $2, start_date = CASE WHEN $3 THEN start_date ELSE $4 END,
            status = CASE WHEN status IN ('expired','closed') THEN 'active' ELSE status END, updated_at = now() WHERE id = $1`,
    [m.id, periodEnd, live, now]);
  await client.query(`UPDATE renewal_orders SET status = 'paid', paid_at = now() WHERE id = $1`, [ro.id]);
  await client.query('UPDATE payments SET membership_id = $2 WHERE id = $1', [payment.id, m.id]);
  if (reservationId) await client.query(`UPDATE seat_reservations SET status = 'converted' WHERE id = $1`, [reservationId]);
  await createProtectedFunds(client, { payment, membershipId: m.id, ownerId: m.sharer_id, periodStart, periodEnd });
  await notify(client, m.user_id, 'renewal_success', `Renewal confirmed. Your access now runs until ${periodEnd.toDateString()}.`, { membershipId: m.id });
  if (m.sharer_id) await notify(client, m.sharer_id, 'renewal_received', 'A member renewed their seat. The new earning is on hold until those 30 days end.', { membershipId: m.id });
  return m;
}

const loadMembership = async (c, id, col, userId) => {
  const { rows: [m] } = await c.query(`SELECT * FROM memberships WHERE id = $1 AND ${col} = $2 FOR UPDATE`, [id, userId]);
  if (!m) throw new AppError(404, 'Membership not found');
  return m;
};
const openInterruption = async (c, membershipId) => (await c.query(
  'SELECT * FROM access_interruptions WHERE membership_id=$1 AND restored_at IS NULL ORDER BY reported_at DESC LIMIT 1 FOR UPDATE',
  [membershipId])).rows[0];
const openDisputeFor = async (c, membershipId) => (await c.query(
  'SELECT id,status FROM disputes WHERE membership_id=$1 AND status=ANY($2) LIMIT 1', [membershipId, C.OPEN_DISPUTE])).rows[0];

// One status the joiner sees (computed on the server so every screen agrees).
function displayStatus(m, { interruption, dispute, now = new Date() } = {}) {
  if (m.status === 'refunded') return 'refunded';
  if (m.status === 'cancelled_no_delivery') return 'cancelled';
  if (m.status === 'left') return 'left';
  if (m.status === 'closed') return 'completed';
  if (m.status === 'disputed' || dispute) return 'in_review';
  if (m.status === 'expired') return 'ended';
  if (m.status === 'pending_invitation') return new Date(m.invitation_deadline) < now ? 'overdue' : 'waiting';
  if (interruption && !interruption.restored_at) {
    return interruption.fix_deadline && new Date(interruption.fix_deadline) <= now ? 'fix_overdue' : 'problem';
  }
  if (m.fulfilment_status === 'restored') return 'fixed';
  if (!m.access_confirmed_at) return 'access_ready';
  if (+new Date(m.end_date) - +now <= 3 * DAY) return 'ending_soon';
  return 'active';
}

async function listForUser(userId) {
  const { rows } = await db.query(
    `SELECT m.*, s.title, s.sharing_method, sv.name AS service_name, sv.logo_path, (m.user_id = $1) AS as_joiner,
            (SELECT row_to_json(i) FROM (SELECT id,restored_at,fix_deadline FROM access_interruptions ai
               WHERE ai.membership_id=m.id ORDER BY ai.reported_at DESC LIMIT 1) i) AS last_interruption,
            (SELECT d.id FROM disputes d WHERE d.membership_id=m.id AND d.status=ANY($2) LIMIT 1) AS open_dispute_id
       FROM memberships m JOIN subscriptions s ON s.id = m.subscription_id JOIN services sv ON sv.id = s.service_id
      WHERE m.user_id = $1 OR m.sharer_id = $1 ORDER BY m.created_at DESC`, [userId, C.OPEN_DISPUTE]);
  return rows.map((m) => {
    const { invite_email: inviteEmail, ...rest } = m;
    return {
      ...(m.as_joiner ? m : rest),               // a sharer sees invite emails only on My shared plans
      status_key: m.as_joiner ? displayStatus(m, { interruption: m.last_interruption, dispute: m.open_dispute_id }) : undefined,
    };
  });
}

// "DM Vendor" (owner decision 2026-12-12): a WhatsApp link for the paying member of a LIVE seat only
// (paid, not ended, refunded, cancelled or left, and before its end date: the same rule as revealing login
// details). Member offers: only when the sharer switched it on for that offer and their registered phone is
// a valid Nigerian number. Official Store: SplitRush support (SUPPORT_WHATSAPP_NUMBER), if set. Only the
// built link is returned, never the phone number on its own; nothing here comes from the browser.
const CONTACT_LIVE = ['pending_invitation', 'active', 'disputed'];
function hostContact(m, now) {
  if (!CONTACT_LIVE.includes(m.status) || !m.payment_id) return null;
  if (m.end_date && new Date(m.end_date) <= now) return null;
  const service = m.service_name || 'subscription';
  if (m.ownership_type === 'official') {
    const url = whatsappLink(site.whatsappNumber(), `Hello, I joined the ${service} subscription from the SplitRush Official Store and would like to discuss something.`);
    return url ? { kind: 'support', label: 'Message SplitRush', url } : null;
  }
  if (!m.member_whatsapp_enabled) return null;
  const url = whatsappLink(whatsappDigits(m.host_phone), 'Hello, I joined your subscription on SplitRush and would like to discuss something with you.');
  return url ? { kind: 'host', label: 'DM Vendor', url } : null;
}

// Full detail for the joiner's subscription page. Never includes login details (those come from
// GET /api/memberships/:id/credentials, which logs every view).
async function getJoinerDetail(joinerId, membershipId) {
  const { rows: [m] } = await db.query(
    `SELECT m.*, s.title, s.sharing_method, s.ownership_type, s.id AS listing_id, sv.name AS service_name, sv.logo_path,
            s.member_whatsapp_enabled, u.phone AS host_phone,
            sp.name AS plan_name, s.billing_period,
            CASE WHEN s.ownership_type='official' THEN 'SplitRush' ELSE split_part(u.full_name,' ',1) END AS host_name,
            p.amount AS paid_amount, p.payment_method, p.verified_at AS paid_at
       FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id JOIN services sv ON sv.id=s.service_id
       LEFT JOIN subscription_plans sp ON sp.id=s.plan_id LEFT JOIN users u ON u.id=s.owner_id
       LEFT JOIN payments p ON p.id=m.payment_id
      WHERE m.id=$1 AND m.user_id=$2`, [membershipId, joinerId]);
  if (!m) throw new AppError(404, 'Membership not found');
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  const [interruptions, disputes, checks, refundRows] = await Promise.all([
    q(`SELECT id,reason,description,started_at,reported_at,fix_deadline,restored_at,joiner_choice,sharer_note,sharer_note_at,escalated_dispute_id
         FROM access_interruptions WHERE membership_id=$1 ORDER BY reported_at DESC LIMIT 10`, [m.id]),
    q(`SELECT id,status,reason,opened_at,resolved_at FROM disputes WHERE membership_id=$1 ORDER BY opened_at DESC LIMIT 5`, [m.id]),
    q(`SELECT check_type,due_at FROM access_checks WHERE membership_id=$1 AND response IS NULL AND check_type<>'initial' ORDER BY due_at`, [m.id]),
    q(`SELECT amount,status,reason,created_at,credited_at FROM refunds WHERE membership_id=$1 AND status NOT IN ('rejected','failed') ORDER BY created_at DESC`, [m.id]),
  ]);
  const latest = interruptions[0] || null;
  const interruption = latest && (!latest.restored_at || m.fulfilment_status === 'restored') ? latest : null;
  const dispute = disputes.find((d) => C.OPEN_DISPUTE.includes(d.status)) || null;
  const now = new Date();
  const statusKey = displayStatus(m, { interruption, dispute, now });
  let leaveQuote = null;
  if (statusKey === 'fix_overdue') leaveQuote = await db.withTransaction((c) => quoteLeaveRefund(c, m));
  const reportWindowEnds = m.status === 'expired' ? new Date(+new Date(m.end_date) + C.FINAL_WINDOW_MS) : null;
  const contact = hostContact(m, now);
  return {
    membership: {
      id: m.id, status: m.status, statusKey, fulfilmentStatus: m.fulfilment_status, startDate: m.start_date, endDate: m.end_date,
      deliveredAt: m.delivered_at, deliveryDeadline: m.invitation_deadline, inviteEmail: m.invite_email,
      accessConfirmedAt: m.access_confirmed_at, confirmedBy: m.confirmed_by, createdAt: m.created_at, reportWindowEnds,
    },
    listing: {
      id: m.listing_id, title: m.title, serviceName: m.service_name, planName: m.plan_name, logoPath: m.logo_path,
      sharingMethod: m.sharing_method, hostName: m.host_name, billingPeriod: m.billing_period,
    },
    payment: { amount: m.paid_amount, method: m.payment_method, paidAt: m.paid_at },
    contact,
    interruption, interruptions, dispute, disputes, pendingChecks: checks, refunds: refundRows, leaveQuote,
  };
}

// Sharer (or admin for Official Store listings) delivered the invite.
async function deliverInvitation(c, m, title) {
  if (m.status !== 'pending_invitation') throw new AppError(409, 'Access was already delivered for this seat');
  const end = await startPeriodAtDelivery(c, m);
  await c.query(`UPDATE invitations SET invitation_status = 'sent', sent_at = now() WHERE membership_id = $1`, [m.id]);
  await notify(c, m.user_id, 'invitation_sent',
    `Your invite for "${title}" was sent to ${m.invite_email || 'your email'}. Accept it, then tell us if it works. Your 30 days run until ${end.toDateString()}.`,
    { membershipId: m.id });
  return { id: m.id, status: 'active', deliveredAt: new Date(), endDate: end };
}

async function markInvitationSent(sharerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'sharer_id', sharerId);
    const { rows: [s] } = await c.query('SELECT sharing_method,title FROM subscriptions WHERE id=$1', [m.subscription_id]);
    if (s.sharing_method !== 'invitation') throw new AppError(409, 'This seat uses shared login details, not an invite');
    return deliverInvitation(c, m, s.title);
  });
}

// Shared-login listings: when login details are saved, every seat still waiting gets access at once.
async function deliverCredentialsToWaiting(c, subscriptionId) {
  const { rows } = await c.query(
    `SELECT m.*, s.title, s.sharing_method FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id
      WHERE m.subscription_id=$1 AND m.status='pending_invitation' FOR UPDATE OF m`, [subscriptionId]);
  for (const m of rows) {
    await startPeriodAtDelivery(c, m);
    await notify(c, m.user_id, 'access_ready', `Your ${m.sharing_method === 'invite_link' ? 'invite link' : 'login details'} for "${m.title}" ${m.sharing_method === 'invite_link' ? 'is' : 'are'} ready in My subs.`, { membershipId: m.id });
  }
  return rows.length;
}

// The joiner may correct the invite email until the invite is sent (wrong-email edge case).
async function updateInviteEmail(joinerId, membershipId, email) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    if (m.status !== 'pending_invitation' || m.invite_email === null) throw new AppError(409, 'The invite email can only be changed before the invite is sent');
    await c.query('UPDATE memberships SET invite_email=$2,updated_at=now() WHERE id=$1', [m.id, email]);
    if (m.sharer_id) await notify(c, m.sharer_id, 'invite_email_changed', `A member changed their invite email to ${email}.`, { membershipId: m.id });
    return { id: m.id, inviteEmail: email };
  });
}

// Joiner confirms access works (also used to confirm a fix).
async function confirmAccess(joinerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    if (!m.delivered_at) throw new AppError(409, 'Access has not been delivered yet');
    if (!['active'].includes(m.status)) throw new AppError(409, 'This seat is not active');
    if (await openInterruption(c, m.id)) throw new AppError(409, 'A problem is still open. Wait for the host to fix it, or choose what to do next.');
    await c.query(
      `UPDATE memberships SET access_confirmed_at = COALESCE(access_confirmed_at, now()), confirmed_by = 'joiner',
              fulfilment_status = 'access_confirmed', updated_at = now() WHERE id = $1`, [m.id]);
    await c.query(`INSERT INTO access_checks(membership_id, check_type, due_at, response, responded_at) VALUES ($1,'initial',now(),'yes',now()) ON CONFLICT DO NOTHING`, [m.id]);
    if (m.fulfilment_status === 'restored' && m.sharer_id) {
      await notify(c, m.sharer_id, 'access_fix_confirmed', 'The member confirmed their access works again.', { membershipId: m.id });
    }
    return { id: m.id, accessConfirmed: true };
  });
}

// Several members reporting within 24h: pause the listing for new joiners and open one admin case.
async function checkGroupReports(c, subscriptionId) {
  const { rows: [g] } = await c.query(
    `SELECT count(DISTINCT i.membership_id)::int AS n FROM access_interruptions i JOIN memberships m ON m.id=i.membership_id
      WHERE m.subscription_id=$1 AND i.reported_at > now() - ($2 || ' milliseconds')::interval`,
    [subscriptionId, String(C.GROUP_REPORT_WINDOW_MS)]);
  if (g.n < C.GROUP_REPORT_THRESHOLD) return null;
  const inserted = await c.query(
    `INSERT INTO access_incidents(subscription_id) VALUES ($1) ON CONFLICT (subscription_id) WHERE status='open' DO NOTHING RETURNING id`,
    [subscriptionId]);
  const { rows: [incident] } = await c.query(`SELECT id FROM access_incidents WHERE subscription_id=$1 AND status='open'`, [subscriptionId]);
  await c.query(
    `UPDATE access_interruptions i SET incident_id=$2 FROM memberships m
      WHERE m.id=i.membership_id AND m.subscription_id=$1 AND i.incident_id IS NULL
        AND (i.restored_at IS NULL OR i.reported_at > now() - ($3 || ' milliseconds')::interval)`,
    [subscriptionId, incident.id, String(C.GROUP_REPORT_WINDOW_MS)]);
  if (inserted.rowCount) {
    const { rows: [s] } = await c.query(
      `UPDATE subscriptions SET status='paused', paused_reason='group_report', updated_at=now()
        WHERE id=$1 AND status='active' RETURNING owner_id,title`, [subscriptionId]);
    const { rows: [l] } = await c.query('SELECT owner_id,title FROM subscriptions WHERE id=$1', [subscriptionId]);
    if (l.owner_id) {
      await notify(c, l.owner_id, 'listing_paused_group', `Several members reported problems with "${l.title}". It is paused for new joiners while SplitRush reviews it. Fix access for each member as soon as possible.`, { subscriptionId });
    }
    await notifyAdmins(c, 'access_incident', `Grouped access problem: ${g.n} members of "${l.title}" reported problems within 24 hours.${s ? ' The listing was paused.' : ''}`, { incidentId: incident.id, subscriptionId });
  }
  return incident.id;
}

// Records a problem. The sharer has 24h to fix it; the clock for refunds is the reported start time.
async function recordInterruption(c, m, { reason = 'lost_access', description, startedAt, source = 'joiner_report' }) {
  const now = new Date();
  // What counts for an automatic refund is limited (refundService.refundableStart); an earlier claim is kept
  // in claimed_started_at for an admin.
  const { startedAt: started, claimedStartedAt } = await refunds.refundableStart(c, m, {
    claimedAt: startedAt, neverWorked: ['never_received', 'invite_missing', 'login_wrong'].includes(reason), now });
  const fixDeadline = new Date(+now + C.FIX_WINDOW_MS);
  const { rows: [row] } = await c.query(
    `INSERT INTO access_interruptions(membership_id, started_at, source, description, reason, fix_deadline, claimed_started_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [m.id, started, source, description || null, reason, fixDeadline, claimedStartedAt]);
  await c.query(`UPDATE memberships SET fulfilment_status = 'interrupted', updated_at = now() WHERE id = $1`, [m.id]);
  if (m.sharer_id) {
    await notify(c, m.sharer_id, 'access_problem', `A member reported that ${REASON_LABEL[reason] || REASON_LABEL.other}. You have 24 hours to fix it.`, { membershipId: m.id });
  }
  await checkGroupReports(c, m.subscription_id);
  return row;
}

async function reportAccess(joinerId, membershipId, body) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    if (m.status === 'pending_invitation') throw new AppError(409, 'Your access has not been delivered yet. If the deadline passes you can cancel for a full refund.');
    if (m.status === 'expired') throw new AppError(409, 'This 30-day period has ended. Report the problem to SplitRush instead.', 'USE_DISPUTE');
    if (m.status !== 'active') throw new AppError(409, 'Problems can only be reported on an active seat');
    if (await openDisputeFor(c, m.id)) throw new AppError(409, 'SplitRush is already reviewing a case for this seat');
    const open = await openInterruption(c, m.id);
    if (open) throw new AppError(409, 'You already reported a problem that is still open');
    // The host said it was fixed but it still does not work: reopen the same report, so the time in
    // between still counts as time without access.
    if (m.fulfilment_status === 'restored') {
      const { rows: [last] } = await c.query(
        `SELECT * FROM access_interruptions WHERE membership_id=$1 AND restored_at > now() - interval '72 hours'
          ORDER BY restored_at DESC LIMIT 1 FOR UPDATE`, [m.id]);
      if (last) {
        await c.query(
          `UPDATE access_interruptions SET restored_at=NULL, fix_deadline=$2, joiner_choice=NULL, joiner_choice_at=NULL,
                  description=concat_ws(E'\n', description, $3::text) WHERE id=$1`,
          [last.id, new Date(Date.now() + C.FIX_WINDOW_MS), body.description ? `Still not working: ${body.description}` : 'Still not working']);
        await c.query(`UPDATE memberships SET fulfilment_status='interrupted', updated_at=now() WHERE id=$1`, [m.id]);
        if (m.sharer_id) await notify(c, m.sharer_id, 'access_problem', 'The member says access still does not work. You have 24 hours to fix it.', { membershipId: m.id });
        return { id: m.id, fulfilment_status: 'interrupted', reopened: true, fixWindowHours: 24 };
      }
    }
    const row = await recordInterruption(c, m, body);
    return { id: m.id, fulfilment_status: 'interrupted', interruptionId: row.id, fixWindowHours: 24 };
  });
}

// Sharer says access is fixed (closes the report; the joiner is asked to confirm).
async function markAccessRestored(sharerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'sharer_id', sharerId);
    const open = await openInterruption(c, m.id);
    if (!open) throw new AppError(409, 'There is no open problem on this seat');
    if (open.joiner_choice === 'leave') throw new AppError(409, 'The member already left this seat');
    await c.query('UPDATE access_interruptions SET restored_at = now() WHERE id = $1', [open.id]);
    await c.query(`UPDATE memberships SET fulfilment_status = 'restored', updated_at = now() WHERE id = $1`, [m.id]);
    await notify(c, m.user_id, 'access_restored', 'The host says your access is fixed. Please check and confirm in My subs.', { membershipId: m.id });
    return { id: m.id, fulfilment_status: 'restored' };
  });
}

// Sharer replies to a problem report. The text is shown in the app only; the notification (and its
// email) only says a reply exists, so nothing typed here is ever emailed.
async function replyToReport(sharerId, membershipId, note) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'sharer_id', sharerId);
    const { rows: [last] } = await c.query(
      'SELECT id FROM access_interruptions WHERE membership_id=$1 ORDER BY reported_at DESC LIMIT 1 FOR UPDATE', [m.id]);
    if (!last) throw new AppError(409, 'There is no problem report on this seat');
    await c.query('UPDATE access_interruptions SET sharer_note=$2, sharer_note_at=now() WHERE id=$1', [last.id, note]);
    await notify(c, m.user_id, 'host_reply', 'Your host replied about your problem. Open My subs to read it.', { membershipId: m.id });
    return { id: m.id, replied: true };
  });
}

// Refund for leaving: the time without access in the current paid period (an unfixed problem runs
// to the end of the period), worked out by the existing refund formula. Server-side only.
async function quoteLeaveRefund(c, m) {
  const { rows: [f] } = await c.query(
    'SELECT * FROM protected_funds WHERE membership_id=$1 AND period_start <= now() ORDER BY period_end DESC LIMIT 1', [m.id]);
  if (!f) return null;
  const { rows: [p] } = await c.query('SELECT amount FROM payments WHERE id=$1', [f.payment_id]);
  const hours = await refunds.computeUnfulfilledHours(c, { membershipId: m.id, periodStart: f.period_start, periodEnd: f.period_end });
  const totalHours = refunds.periodHours(f.period_start, f.period_end);
  const remaining = p.amount - (await refunds.alreadyRefunded(c, f.payment_id));
  // Months already paid for after this one come back in full too (refundPrepaidPeriods).
  const { rows: [later] } = await c.query(
    `SELECT COALESCE(sum(x.amount - x.refunded),0)::bigint AS n FROM (
       SELECT p.amount, (SELECT COALESCE(sum(r.amount),0) FROM refunds r WHERE r.payment_id=p.id AND r.status NOT IN ('rejected','failed')) AS refunded
         FROM protected_funds pf JOIN payments p ON p.id=pf.payment_id
        WHERE pf.membership_id=$1 AND pf.period_start > now() AND pf.status <> 'reversed') x`, [m.id]);
  // The joiner says it began earlier than an automatic refund can count: only a SplitRush case can decide that.
  const { rows: [earlier] } = await c.query(
    'SELECT 1 FROM access_interruptions WHERE membership_id=$1 AND restored_at IS NULL AND claimed_started_at IS NOT NULL LIMIT 1', [m.id]);
  return { paymentId: f.payment_id, unfulfilledHours: hours, totalHours, amount: Math.max(0, Math.min(refundForHours(p.amount, hours, totalHours), remaining)),
    prepaidAmount: Number(later.n), earlierClaim: Boolean(earlier) };
}

async function loadOverdueProblem(c, m) {
  const open = await openInterruption(c, m.id);
  if (!open) throw new AppError(409, 'There is no open problem on this seat');
  if (new Date(open.fix_deadline) > new Date()) throw new AppError(409, 'The host still has time to fix this problem');
  return open;
}

// After the 24h fix window: the joiner keeps waiting.
async function chooseWait(joinerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    const open = await loadOverdueProblem(c, m);
    await c.query(`UPDATE access_interruptions SET joiner_choice='wait', joiner_choice_at=now() WHERE id=$1`, [open.id]);
    if (m.sharer_id) await notify(c, m.sharer_id, 'member_waiting', 'The member is still waiting for you to fix their access.', { membershipId: m.id });
    return { id: m.id, choice: 'wait' };
  });
}

// After the 24h fix window: the joiner leaves. Unused time is refunded to their wallet, the seat is
// freed, and the sharer receives a strike (agreed rule) with the processor fee recovered as for disputes.
async function leaveSeat(joinerId, membershipId) {
  const { refund, prepaid } = await db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    if (m.status !== 'active') throw new AppError(409, 'This seat is not active');
    if (await openDisputeFor(c, m.id)) throw new AppError(409, 'SplitRush is already reviewing a case for this seat');
    const open = await loadOverdueProblem(c, m);
    const quote = await quoteLeaveRefund(c, m);
    let r = null;
    if (quote && quote.amount > 0) {
      r = await refunds.createRefund(c, { paymentId: quote.paymentId, membershipId: m.id, amount: quote.amount, reason: 'access_not_fixed',
        requestedBy: joinerId, status: 'approved', key: `refund:leave:${m.id}:${open.id}` });
    }
    const later = await refunds.refundPrepaidPeriods(c, m.id, { requestedBy: joinerId });
    const back = (r ? r.amount : 0) + later.reduce((sum, x) => sum + x.amount, 0);
    await c.query(`UPDATE access_interruptions SET joiner_choice='leave', joiner_choice_at=now() WHERE id=$1`, [open.id]);
    await c.query(`UPDATE memberships SET status='left', fulfilment_status='failed', cancelled_at=now(), updated_at=now() WHERE id=$1`, [m.id]);
    if (m.sharer_id) {
      await trust.issueStrike(c, m.sharer_id, null, 'Access not fixed within 24 hours; member left');
      await require('./disputeService').recoverProcessorFee(c, quote ? quote.paymentId : m.payment_id);
      await notify(c, m.sharer_id, 'member_left', 'A member left because access was not fixed within 24 hours. A strike was recorded and the unused time was refunded from this earning.', { membershipId: m.id });
    }
    await notify(c, m.user_id, 'member_left_refund', back ? `You left this seat. ₦${Math.round(back / 100).toLocaleString('en-NG')} is being returned to your SplitRush wallet.` : 'You left this seat.', { membershipId: m.id });
    await audit(c, { userId: joinerId, action: 'membership.leave', entityType: 'membership', entityId: m.id, details: { refund: r && r.amount, prepaidRefund: back - (r ? r.amount : 0) } });
    return { refund: r, prepaid: later };
  });
  for (const r of [refund, ...prepaid].filter(Boolean)) await refunds.processRefund(r.id);
  return { id: membershipId, status: 'left', refund: refund ? { id: refund.id, amount: refund.amount } : null,
    prepaidRefunds: prepaid.map((r) => ({ id: r.id, amount: r.amount })) };
}

// Pulse-check answer (day 10 / day 20 / expiry). "No" opens a problem report.
async function answerAccessCheck(joinerId, membershipId, { checkType, response }) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    const upd = await c.query(
      `UPDATE access_checks SET response = $3, responded_at = now() WHERE membership_id = $1 AND check_type = $2 AND response IS NULL`, [m.id, checkType, response]);
    if (!upd.rowCount) throw new AppError(404, 'No pending access check of that type');
    if (response === 'no' && m.status === 'active' && !(await openInterruption(c, m.id))) {
      await recordInterruption(c, m, { source: 'pulse_check', reason: 'lost_access', description: `Reported at the ${checkType} check` });
    }
    return { id: m.id, recorded: response };
  });
}

// Voluntary cancellation: NO refund, access continues, sharer earnings untouched.
async function cancelVoluntary(joinerId, membershipId) {
  return db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    await c.query('UPDATE memberships SET cancelled_at = COALESCE(cancelled_at, now()), updated_at = now() WHERE id = $1', [m.id]);
    return { id: m.id, refund: false, accessUntil: m.end_date, message: 'No refund applies. Your access continues until the expiry date.' };
  });
}

// Access not delivered within 12h: full refund to the joiner's wallet and a strike for the sharer.
async function cancelUndelivered(c, m, { requestedBy, adminId = null }) {
  if (m.status !== 'pending_invitation' || new Date(m.invitation_deadline) > new Date()) {
    throw new AppError(409, 'A full refund is only available after the 12-hour delivery deadline passes');
  }
  const r = await refunds.createRefund(c, { paymentId: m.payment_id, membershipId: m.id, amount: Number.MAX_SAFE_INTEGER, reason: 'no_delivery',
    requestedBy, approvedBy: adminId, status: 'approved', key: `refund:no_delivery:${m.id}` });
  await c.query(`UPDATE memberships SET status = 'cancelled_no_delivery', fulfilment_status = 'failed', cancelled_at = now(), updated_at = now() WHERE id = $1`, [m.id]);
  if (m.sharer_id) {
    await trust.issueStrike(c, m.sharer_id, null, 'Access not delivered within 12 hours');
    await notify(c, m.sharer_id, 'strike', 'A strike was recorded: access was not delivered within 12 hours, and the member was refunded.', { membershipId: m.id });
  }
  await notify(c, m.user_id, 'no_delivery_refund', 'Your seat was cancelled because access was not delivered in time. The full amount is being returned to your SplitRush wallet.', { membershipId: m.id });
  return r;
}

async function cancelNoDelivery(joinerId, membershipId) {
  const refund = await db.withTransaction(async (c) => {
    const m = await loadMembership(c, membershipId, 'user_id', joinerId);
    return cancelUndelivered(c, m, { requestedBy: joinerId });
  });
  if (refund) await refunds.processRefund(refund.id);   // after commit: credit the wallet
  return { refundId: refund && refund.id, status: 'refunded_to_wallet' };
}

// ---- Scheduled-job helpers ----
async function expireDue() {
  const { rows } = await db.query(`UPDATE memberships SET status = 'expired', updated_at = now() WHERE status = 'active' AND end_date <= now() RETURNING id, user_id`);
  for (const m of rows) await notify(db, m.user_id, 'membership_expired', 'Your 30-day period has ended. You have 48 hours to report any access problem.', { membershipId: m.id });
  // After the 48h window with no open dispute or unresolved report, the membership is closed (counts toward sharer completions).
  await db.query(
    `UPDATE memberships m SET status = 'closed', updated_at = now()
      WHERE m.status = 'expired' AND m.end_date + interval '48 hours' <= now()
        AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.membership_id = m.id AND d.status = ANY($1))
        AND NOT EXISTS (SELECT 1 FROM access_interruptions i WHERE i.membership_id = m.id AND i.restored_at IS NULL
                         AND i.joiner_choice IS DISTINCT FROM 'leave')`, [C.OPEN_DISPUTE]);
}

async function sendAccessPulses() {
  // Day-10 and day-20 prompts, counted from delivery.
  for (const [type, days] of [['day10', 10], ['day20', 20]]) {
    const { rows } = await db.query(
      `INSERT INTO access_checks(membership_id, check_type, due_at)
       SELECT id, $1, start_date + ($2 || ' days')::interval FROM memberships
        WHERE status = 'active' AND delivered_at IS NOT NULL AND start_date + ($2 || ' days')::interval <= now()
          AND end_date > now()
       ON CONFLICT DO NOTHING RETURNING membership_id`, [type, days]);
    for (const r of rows) {
      const { rows: [m] } = await db.query('SELECT user_id FROM memberships WHERE id = $1', [r.membership_id]);
      await notify(db, m.user_id, 'access_check', 'Do you still have access to your subscription? Answer in My subs.', { membershipId: r.membership_id, checkType: type });
    }
  }
  // Expiry prompt.
  const { rows: exp } = await db.query(
    `INSERT INTO access_checks(membership_id, check_type, due_at)
     SELECT id, 'expiry', end_date FROM memberships WHERE status IN ('expired','disputed') AND end_date <= now() AND end_date + interval '48 hours' > now()
     ON CONFLICT DO NOTHING RETURNING membership_id`);
  for (const r of exp) {
    const { rows: [m] } = await db.query('SELECT user_id FROM memberships WHERE id = $1', [r.membership_id]);
    await notify(db, m.user_id, 'access_check', 'Did your access work until the end? Report any problem within 48 hours.', { membershipId: r.membership_id, checkType: 'expiry' });
  }
  await db.query(`UPDATE access_checks SET response = 'no_response' WHERE response IS NULL AND due_at < now() - interval '48 hours'`);
  // Reminders to confirm access at 24h and 48h after delivery...
  const { rows: rem } = await db.query(
    `UPDATE memberships SET confirm_reminders = confirm_reminders + 1
      WHERE status='active' AND fulfilment_status = 'invited' AND access_confirmed_at IS NULL AND delivered_at IS NOT NULL
        AND confirm_reminders < 2 AND delivered_at + ((confirm_reminders + 1) * interval '24 hours') <= now() RETURNING id, user_id`);
  for (const m of rem) await notify(db, m.user_id, 'confirm_access', 'Please tell us whether your access works (My subs).', { membershipId: m.id });
  // ...and after 72h of silence the seat counts as working (the joiner can still report problems).
  const { rows: auto } = await db.query(
    `UPDATE memberships SET access_confirmed_at = now(), confirmed_by = 'timeout', fulfilment_status = 'access_confirmed', updated_at = now()
      WHERE status='active' AND fulfilment_status = 'invited' AND access_confirmed_at IS NULL AND delivered_at IS NOT NULL
        AND delivered_at + ($1 || ' milliseconds')::interval <= now() RETURNING id, user_id`, [String(C.AUTO_CONFIRM_MS)]);
  for (const m of auto) {
    await notify(db, m.user_id, 'access_auto_confirmed', 'We did not hear from you for 3 days, so your access is marked as working. You can still report a problem any time before your subscription ends.', { membershipId: m.id });
  }
  // Tell the joiner when the host's 24h fix window has passed (once per report).
  const { rows: overdue } = await db.query(
    `SELECT i.id, m.user_id, m.id AS membership_id FROM access_interruptions i JOIN memberships m ON m.id=i.membership_id
      WHERE i.restored_at IS NULL AND i.joiner_choice IS NULL AND i.fix_deadline <= now() AND m.status='active'
        AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.type='fix_window_passed' AND n.data->>'interruptionId' = i.id::text)`);
  for (const o of overdue) {
    await notify(db, o.user_id, 'fix_window_passed', 'Your host did not fix your access within 24 hours. You can keep waiting, leave with a refund for the unused time, or ask SplitRush to step in.', { membershipId: o.membership_id, interruptionId: o.id });
  }
}

async function flagOverdueInvitations() {
  const { rows } = await db.query(
    `UPDATE memberships SET fulfilment_status = 'invitation_overdue', updated_at = now()
      WHERE status = 'pending_invitation' AND fulfilment_status = 'awaiting_invitation' AND invitation_deadline < now() RETURNING id, user_id, sharer_id`);
  for (const m of rows) {
    await notify(db, m.user_id, 'invitation_overdue', 'The host missed the 12-hour delivery deadline. You can cancel for a full refund to your wallet, or keep waiting.', { membershipId: m.id });
    if (m.sharer_id) {
      await notify(db, m.sharer_id, 'invitation_overdue', 'You missed the 12-hour delivery deadline. The member can now cancel for a full refund, and you would receive a strike.', { membershipId: m.id });
    }
  }
}

// Agreed rule: a problem nobody resolved (and a seat never delivered) becomes a SplitRush case
// when the paid period and its 48h window end, so the sharer's earning is never frozen forever.
async function escalateUnresolved() {
  const disputes = require('./disputeService');
  const { rows } = await db.query(
    `SELECT m.id AS membership_id, i.id AS interruption_id, i.reason, i.description
       FROM memberships m
       JOIN protected_funds f ON f.membership_id=m.id AND f.payment_id=m.payment_id
       LEFT JOIN LATERAL (SELECT * FROM access_interruptions ai WHERE ai.membership_id=m.id AND ai.restored_at IS NULL
                            AND ai.joiner_choice IS DISTINCT FROM 'leave' ORDER BY ai.reported_at DESC LIMIT 1) i ON true
      WHERE m.status IN ('active','expired','pending_invitation')
        AND f.period_end + ($1 || ' milliseconds')::interval <= now()
        AND (i.id IS NOT NULL OR m.status = 'pending_invitation')
        AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.membership_id=m.id AND d.status=ANY($2))
      LIMIT 50`, [String(C.FINAL_WINDOW_MS), C.OPEN_DISPUTE]);
  for (const r of rows) {
    try {
      await db.withTransaction(async (c) => {
        const { rows: [m] } = await c.query('SELECT * FROM memberships WHERE id=$1 FOR UPDATE', [r.membership_id]);
        const undelivered = m.status === 'pending_invitation';
        await disputes.createSystemDispute(c, m, {
          reason: undelivered ? 'no_access' : disputes.reportReasonToDispute(r.reason),
          description: undelivered ? 'Opened by SplitRush: access was never delivered for this paid period.'
            : `Opened by SplitRush: a reported problem was not resolved by the end of the period. ${r.description || ''}`.trim(),
          interruptionId: r.interruption_id,
        });
      });
    } catch (e) { console.error('[escalateUnresolved]', r.membership_id, e.message); require('../monitoring').reportBackground(e, 'escalateUnresolved', 'escalate'); }
  }
  return rows.length;
}

module.exports = {
  activateFromPayment, extendFromRenewal, listForUser, getJoinerDetail, displayStatus,
  markInvitationSent, deliverInvitation, deliverCredentialsToWaiting, updateInviteEmail,
  confirmAccess, reportAccess, recordInterruption, markAccessRestored, replyToReport,
  quoteLeaveRefund, chooseWait, leaveSeat, answerAccessCheck, cancelVoluntary, cancelUndelivered, cancelNoDelivery,
  expireDue, sendAccessPulses, flagOverdueInvitations, escalateUnresolved, checkGroupReports,
};

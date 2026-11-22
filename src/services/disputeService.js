// Tiered dispute resolution (spec section 11): open, respond, decide, auto-resolve, appeal, reopen.
const db = require('../config/database');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { getSetting } = require('../config/settings');
const { refundForHours } = require('../utils/money');
const refunds = require('./refundService');
const trust = require('./trustService');
const { notify } = require('./notificationService');
const { audit } = require('../utils/audit');

const event = (c, disputeId, actorId, type, details = {}) =>
  c.query('INSERT INTO dispute_events(dispute_id, actor_id, event_type, event_details) VALUES ($1,$2,$3,$4)', [disputeId, actorId || null, type, details]);

// The paid period a dispute concerns: the latest period that has started.
async function currentFunds(c, membershipId) {
  const { rows: [f] } = await c.query(
    'SELECT * FROM protected_funds WHERE membership_id = $1 AND period_start <= now() ORDER BY period_end DESC LIMIT 1', [membershipId]);
  return f;
}

async function openDispute(joinerId, { membershipId, reason, description, startedAt }) {
  return db.withTransaction(async (c) => {
    const { rows: [m] } = await c.query('SELECT * FROM memberships WHERE id = $1 AND user_id = $2 FOR UPDATE', [membershipId, joinerId]);
    if (!m) throw new AppError(404, 'Membership not found');
    const f = await currentFunds(c, m.id);
    if (!f) throw new AppError(409, 'No paid period found for this membership');
    const { rows: [dup] } = await c.query('SELECT 1 FROM disputes WHERE membership_id = $1 AND status = ANY($2)', [m.id, C.OPEN_DISPUTE]);
    if (dup) throw new AppError(409, 'A dispute is already open for this membership');
    if (reason === 'no_access' && m.access_confirmed_at) {
      // Access was confirmed, so "never worked" is not credible; the joiner must report an interruption instead.
      throw new AppError(422, 'You confirmed access earlier. Please report the interruption with the time it started.', 'ACCESS_CONFIRMED');
    }
    const windowEnd = new Date(+new Date(f.period_end) + C.FINAL_WINDOW_MS);   // 48h after the RECORDED expiry timestamp
    const late = new Date() > windowEnd;
    const base = [m.id, f.payment_id, joinerId, m.sharer_id, reason, description, new Date(Date.now() + C.SHARER_RESPONSE_MS), windowEnd];
    if (late) {
      // Saved for the record, but only an admin can reopen it (with a recorded reason).
      const { rows: [d] } = await c.query(
        `INSERT INTO disputes(membership_id,payment_id,joiner_id,sharer_id,reason,description,response_deadline,final_window_deadline,status,is_late_dispute)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'late_rejected',true) RETURNING *`, base);
      await event(c, d.id, joinerId, 'late_attempt');
      return { ...d, message: 'The 48-hour dispute window has closed. An admin may review exceptional cases.' };
    }
    // Routing: high value, repeat claimants and fraud flags go to full review.
    const threshold = await getSetting('dispute_threshold');
    const { rows: [rej] } = await c.query(
      `SELECT count(*) AS n FROM disputes d JOIN dispute_decisions dd ON dd.dispute_id = d.id
        WHERE d.joiner_id = $1 AND dd.decision = 'none' AND d.created_at > now() - interval '90 days'`, [joinerId]);
    const tier = (f.gross_amount > threshold || rej.n >= 3) ? 'full_review' : 'standard';
    const { rows: [d] } = await c.query(
      `INSERT INTO disputes(membership_id,payment_id,joiner_id,sharer_id,reason,description,response_deadline,final_window_deadline,tier)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [...base, tier]);
    // Freeze: earnings cannot be released while the dispute is open.
    await c.query(`UPDATE protected_funds SET status = 'disputed' WHERE id = $1 AND status IN ('protected','partially_refunded','eligible')`, [f.id]);
    await c.query(`UPDATE memberships SET status = 'disputed', updated_at = now() WHERE id = $1 AND status IN ('active','expired','pending_invitation')`, [m.id]);
    if (reason !== 'no_access') {
      const { rows: [open] } = await c.query('SELECT 1 FROM access_interruptions WHERE membership_id = $1 AND restored_at IS NULL', [m.id]);
      if (!open) {
        const started = startedAt ? new Date(Math.min(+new Date(startedAt), Date.now())) : new Date();
        await c.query(`INSERT INTO access_interruptions(membership_id, started_at, source, description) VALUES ($1,$2,'dispute',$3)`,
          [m.id, new Date(Math.max(+started, +new Date(m.start_date))), description]);
      }
    }
    await event(c, d.id, joinerId, 'opened', { reason, tier });
    await notify(c, m.sharer_id, 'dispute_opened', 'A dispute was opened. Please respond within 48 hours.', { disputeId: d.id });
    return d;
  });
}

async function loadForParticipant(c, user, disputeId) {
  const { rows: [d] } = await c.query('SELECT * FROM disputes WHERE id = $1', [disputeId]);
  if (!d || (user.role !== 'admin' && user.id !== d.joiner_id && user.id !== d.sharer_id)) throw new AppError(404, 'Dispute not found');
  return d;
}

async function getDetail(user, disputeId) {
  const d = await loadForParticipant(db, user, disputeId);
  const q = (sql, p) => db.query(sql, p).then((r) => r.rows);
  const out = {
    dispute: d,
    messages: await q('SELECT * FROM dispute_messages WHERE dispute_id = $1 ORDER BY created_at', [d.id]),
    decisions: await q('SELECT * FROM dispute_decisions WHERE dispute_id = $1 ORDER BY created_at', [d.id]),
    interruptions: await q('SELECT * FROM access_interruptions WHERE membership_id = $1 ORDER BY started_at', [d.membership_id]),
  };
  if (user.role === 'admin') {                         // admin also sees the backend's proposed refund and the money state
    out.suggestedRefund = await db.withTransaction((c) => proposeRefund(c, d));
    out.funds = (await q('SELECT * FROM protected_funds WHERE payment_id = $1', [d.payment_id]))[0];
    out.events = await q('SELECT * FROM dispute_events WHERE dispute_id = $1 ORDER BY created_at', [d.id]);
  }
  return out;
}

async function addMessage(user, disputeId, { message, attachmentReference }) {
  const d = await loadForParticipant(db, user, disputeId);
  if (['closed'].includes(d.status)) throw new AppError(409, 'Dispute is closed');
  const { rows: [m] } = await db.query(
    'INSERT INTO dispute_messages(dispute_id, sender_id, message, attachment_reference) VALUES ($1,$2,$3,$4) RETURNING *', [d.id, user.id, message, attachmentReference || null]);
  return m;
}

async function respond(sharerId, disputeId, message) {
  return db.withTransaction(async (c) => {
    const { rows: [d] } = await c.query('SELECT * FROM disputes WHERE id = $1 AND sharer_id = $2 FOR UPDATE', [disputeId, sharerId]);
    if (!d) throw new AppError(404, 'Dispute not found');
    await c.query('INSERT INTO dispute_messages(dispute_id, sender_id, message) VALUES ($1,$2,$3)', [d.id, sharerId, message]);
    // A sharer reply moves the case to human review and stops the automatic "no response" rule.
    await c.query(`UPDATE disputes SET sharer_responded_at = now(), status = CASE WHEN status = 'awaiting_sharer' THEN 'under_review' ELSE status END, tier = CASE WHEN tier = 'automatic' THEN 'standard' ELSE tier END WHERE id = $1`, [d.id]);
    await event(c, d.id, sharerId, 'sharer_responded');
    await notify(c, d.joiner_id, 'dispute_response', 'The sharer responded to your dispute.', { disputeId: d.id });
    return { id: d.id, status: 'under_review' };
  });
}

// Backend-calculated refund proposal: admin approves this, never types an arbitrary number.
async function proposeRefund(c, d) {
  const { rows: [m] } = await c.query('SELECT * FROM memberships WHERE id = $1', [d.membership_id]);
  const { rows: [p] } = await c.query('SELECT * FROM payments WHERE id = $1', [d.payment_id]);
  const f = await currentFunds(c, m.id);
  const neverDelivered = d.reason === 'no_access' && !m.access_confirmed_at;
  const hours = neverDelivered ? C.MEMBERSHIP_HOURS
    : await refunds.computeUnfulfilledHours(c, { membershipId: m.id, periodStart: f.period_start, periodEnd: f.period_end });
  const remaining = p.amount - (await refunds.alreadyRefunded(c, p.id));
  return { unfulfilledHours: hours, totalHours: C.MEMBERSHIP_HOURS, originalAmount: p.amount, refundAmount: Math.min(refundForHours(p.amount, hours), remaining), remaining };
}

// After a decision, return the membership to its normal state (or mark it refunded).
async function restoreMembershipAfterDecision(c, membershipId, refundAmount) {
  const { rows: [m] } = await c.query('SELECT end_date, payment_id FROM memberships WHERE id = $1', [membershipId]);
  const { rows: [p] } = await c.query('SELECT amount FROM payments WHERE id = $1', [m.payment_id]);
  const full = refundAmount >= p.amount;
  await c.query(
    `UPDATE memberships SET status = CASE WHEN $2 THEN 'refunded' WHEN end_date <= now() THEN 'expired' ELSE 'active' END,
            fulfilment_status = CASE WHEN $2 THEN 'failed' ELSE fulfilment_status END, updated_at = now() WHERE id = $1 AND status = 'disputed'`, [membershipId, full]);
}

// Records a decision. byType='auto' uses automatic rules; refundStatus='pending_admin' queues for confirmation.
async function decide({ adminId, disputeId, decision, reason, byType = 'admin', refundStatus = 'approved' }) {
  const refund = await db.withTransaction(async (c) => {
    const { rows: [d] } = await c.query('SELECT * FROM disputes WHERE id = $1 FOR UPDATE', [disputeId]);
    if (!d) throw new AppError(404, 'Dispute not found');
    if (!['awaiting_sharer', 'under_review', 'awaiting_evidence', 'appealed'].includes(d.status)) throw new AppError(409, 'Dispute cannot be decided in its current state');
    if (d.status === 'appealed') {                     // appeals must be heard by a DIFFERENT admin
      const { rows: [last] } = await c.query('SELECT admin_id FROM dispute_decisions WHERE dispute_id = $1 ORDER BY created_at DESC LIMIT 1', [d.id]);
      if (last && last.admin_id === adminId) throw new AppError(403, 'An appeal must be reviewed by a different admin');
    }
    const proposal = await proposeRefund(c, d);
    let amount = 0;
    if (decision === 'full') amount = proposal.remaining;                    // everything not yet refunded
    if (decision === 'partial') {
      amount = proposal.refundAmount;                                        // computed from recorded timestamps
      if (amount <= 0) throw new AppError(422, 'No unfulfilled period is recorded. Add interruption evidence or choose "no refund".');
    }
    await c.query(
      `INSERT INTO dispute_decisions(dispute_id, decision, decided_by_type, total_hours, unfulfilled_hours, original_amount, refund_amount, admin_reason, admin_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [d.id, decision, byType, proposal.totalHours, decision === 'full' ? proposal.totalHours : proposal.unfulfilledHours, proposal.originalAmount, amount, reason, adminId || null]);

    let r = null;
    if (amount > 0) {
      r = await refunds.createRefund(c, { paymentId: d.payment_id, membershipId: d.membership_id, disputeId: d.id, amount, reason: `dispute_${decision}`,
        requestedBy: d.joiner_id, approvedBy: refundStatus === 'approved' ? adminId : null, status: refundStatus, key: `refund:dispute:${d.id}:${decision}` });
    } else {
      await c.query(`UPDATE protected_funds SET status = 'protected' WHERE payment_id = $1 AND status = 'disputed'`, [d.payment_id]); // unfreeze
    }
    const pending = refundStatus === 'pending_admin' && amount > 0;
    await c.query(
      `UPDATE disputes SET status = $2, resolved_by = $3, resolved_at = CASE WHEN $2 = 'decided' THEN now() ELSE resolved_at END, tier = CASE WHEN $4 THEN 'automatic' ELSE tier END WHERE id = $1`,
      [d.id, pending ? 'under_review' : 'decided', adminId || null, byType === 'auto']);
    if (!pending) {
      await restoreMembershipAfterDecision(c, d.membership_id, amount);
      if (amount > 0) {                                // upheld against the sharer: strike + recover processor fee from held earnings
        await trust.issueStrike(c, d.sharer_id, d.id, `Upheld dispute: ${d.reason}`);
        await recoverProcessorFee(c, d.payment_id);
      }
      await notify(c, d.joiner_id, 'dispute_decided', `Decision: ${decision} refund. ${reason}`, { disputeId: d.id });
      await notify(c, d.sharer_id, 'dispute_decided', `Decision: ${decision} refund. ${reason}`, { disputeId: d.id });
    }
    await event(c, d.id, adminId, 'decision', { decision, amount, byType });
    if (adminId) await audit(c, { userId: adminId, action: 'dispute.decision', entityType: 'dispute', entityId: d.id, details: { decision, amount, reason } });
    return r && r.status === 'approved' ? r : null;
  });
  if (refund) await refunds.processRefund(refund.id);  // contact Flutterwave only after the DB commit
  return { disputeId, decision };
}

// Platform absorbs the processor fee, but may recover it from the at-fault sharer's HELD earnings (never beyond them).
async function recoverProcessorFee(c, paymentId) {
  const { rows: [x] } = await c.query(
    `SELECT p.processor_fee, f.owner_amount, f.fee_recovered, f.id FROM payments p JOIN protected_funds f ON f.payment_id = p.id WHERE p.id = $1 FOR UPDATE OF f`, [paymentId]);
  const recover = Math.min(x.processor_fee - x.fee_recovered, x.owner_amount);
  if (recover <= 0) return;
  await c.query('UPDATE protected_funds SET owner_amount = owner_amount - $2, fee_recovered = fee_recovered + $2 WHERE id = $1', [x.id, recover]);
  await require('./ledgerService').record(c, { type: 'processor_fee_recovery', refType: 'payment', refId: paymentId, from: C.ACCOUNTS.SHARER_PAYABLE, to: C.ACCOUNTS.PLATFORM_REVENUE, amount: recover });
}

// Runs when an admin confirms an automatic refund proposal (refund was 'pending_admin').
async function afterConfirmedRefund(c, disputeId) {
  const { rows: [d] } = await c.query('SELECT * FROM disputes WHERE id = $1', [disputeId]);
  await trust.issueStrike(c, d.sharer_id, d.id, `Upheld dispute: ${d.reason}`);
  await recoverProcessorFee(c, d.payment_id);
  await notify(c, d.joiner_id, 'dispute_decided', 'Your dispute was decided in your favour. A refund is on its way.', { disputeId: d.id });
  await notify(c, d.sharer_id, 'dispute_decided', 'A dispute was decided against you.', { disputeId: d.id });
}

async function review(adminId, disputeId) {
  const { rows: [d] } = await db.query(
    `UPDATE disputes SET status = 'under_review', assigned_admin = $2 WHERE id = $1 AND status IN ('awaiting_sharer','under_review','awaiting_evidence','opened') RETURNING *`, [disputeId, adminId]);
  if (!d) throw new AppError(409, 'Dispute cannot be reviewed in its current state');
  await audit(db, { userId: adminId, action: 'dispute.review', entityType: 'dispute', entityId: disputeId });
  return d;
}

async function appeal(userId, disputeId, reason) {
  return db.withTransaction(async (c) => {
    const { rows: [d] } = await c.query('SELECT * FROM disputes WHERE id = $1 FOR UPDATE', [disputeId]);
    if (!d || ![d.joiner_id, d.sharer_id].includes(userId)) throw new AppError(404, 'Dispute not found');
    if (d.status !== 'decided' || d.appeal_requested_at) throw new AppError(409, 'This dispute cannot be appealed');
    if (Date.now() - +new Date(d.resolved_at) > C.APPEAL_WINDOW_MS) throw new AppError(409, 'The 72-hour appeal window has closed');
    // NOTE: a refund already sent to Flutterwave cannot be reversed here; an appeal can only add to it.
    await c.query(`UPDATE disputes SET status = 'appealed', appeal_requested_at = now(), appeal_reason = $2 WHERE id = $1`, [d.id, reason]);
    await c.query(`UPDATE protected_funds SET status = 'disputed' WHERE payment_id = $1 AND status IN ('protected','eligible')`, [d.payment_id]);
    await event(c, d.id, userId, 'appealed', { reason });
    return { id: d.id, status: 'appealed' };
  });
}

// Admin reopens an exceptional late dispute. A recorded reason is mandatory.
async function reopen(adminId, disputeId, reason) {
  return db.withTransaction(async (c) => {
    const { rows: [d] } = await c.query('SELECT * FROM disputes WHERE id = $1 FOR UPDATE', [disputeId]);
    if (!d || !['late_rejected', 'closed', 'decided'].includes(d.status)) throw new AppError(409, 'Dispute cannot be reopened');
    await c.query(`UPDATE disputes SET status = 'under_review', reopened_by_admin = $2, reopening_reason = $3, assigned_admin = $2, is_late_dispute = true WHERE id = $1`, [d.id, adminId, reason]);
    await c.query(`UPDATE protected_funds SET status = 'disputed' WHERE payment_id = $1 AND status IN ('protected','eligible','partially_refunded')`, [d.payment_id]);
    const { rows: [rel] } = await c.query(`SELECT 1 FROM protected_funds WHERE payment_id = $1 AND status = 'released'`, [d.payment_id]);
    if (rel) await c.query(`INSERT INTO risk_flags(subject_type, subject_id, flag_type, source) VALUES ('dispute',$1,'reopened_after_payout','disputeService')`, [d.id]); // cannot reverse a bank transfer
    await event(c, d.id, adminId, 'reopened', { reason });
    await audit(c, { userId: adminId, action: 'dispute.reopen', entityType: 'dispute', entityId: d.id, details: { reason } });
    return { id: d.id, status: 'under_review' };
  });
}

// Job: applies the automatic rule to disputes where the sharer stayed silent for 48 hours.
async function autoResolveDue() {
  const { rows } = await db.query(`SELECT * FROM disputes WHERE status = 'awaiting_sharer' AND response_deadline < now() LIMIT 50`);
  const threshold = await getSetting('dispute_threshold');
  const auditRate = await getSetting('audit_sample_rate');
  for (const d of rows) {
    try {
      const plan = await db.withTransaction(async (c) => {
        const { rows: [m] } = await c.query('SELECT access_confirmed_at FROM memberships WHERE id = $1', [d.membership_id]);
        const { rows: [rej] } = await c.query(
          `SELECT count(*) AS n FROM disputes x JOIN dispute_decisions dd ON dd.dispute_id = x.id WHERE x.joiner_id = $1 AND dd.decision = 'none' AND x.created_at > now() - interval '90 days'`, [d.joiner_id]);
        const proposal = await proposeRefund(c, d);
        // Evidence check: anything suspicious pauses automation and goes to a human.
        const suspicious = (d.reason === 'no_access' && m.access_confirmed_at) || rej.n >= 3 || proposal.refundAmount <= 0;
        if (suspicious) { await c.query(`UPDATE disputes SET status = 'under_review' WHERE id = $1`, [d.id]); await event(c, d.id, null, 'auto_escalated'); return null; }
        if (Math.random() < auditRate) await c.query(`INSERT INTO risk_flags(subject_type, subject_id, flag_type, source) VALUES ('dispute',$1,'audit_sample','autoResolve')`, [d.id]);
        return proposal;
      });
      if (!plan) continue;
      const full = plan.refundAmount >= plan.remaining;
      await decide({ adminId: null, disputeId: d.id, decision: full ? 'full' : 'partial', byType: 'auto',
        reason: 'Sharer did not respond within 48 hours; refund calculated from recorded interruption time.',
        refundStatus: plan.originalAmount > threshold ? 'pending_admin' : 'approved' }); // above threshold: admin must confirm
    } catch (e) { console.error('auto-resolve failed', d.id, e.message); }
  }
}

async function listForAdmin(status) {
  const { rows } = await db.query(
    `SELECT d.*, p.amount FROM disputes d JOIN payments p ON p.id = d.payment_id
      WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.opened_at DESC LIMIT 100`, [status || null]);
  return rows;
}

module.exports = { openDispute, getDetail, addMessage, respond, review, decide, appeal, reopen, autoResolveDue, listForAdmin, restoreMembershipAfterDecision, afterConfirmedRefund };

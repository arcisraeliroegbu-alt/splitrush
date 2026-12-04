// Transfers held for review, and how an admin resolves them.
//   - Seat payments marked 'flagged' (the verified transfer did not match the checkout: amount,
//     currency or reference).
//   - Wallet top-ups in 'manual_review' (amount mismatch, over the wallet cap, or an unreadable amount).
// Resolutions (admins only, never on their own money: see middleware/noSelfReview):
//   credit_wallet        the money is credited to the payer's SplitRush wallet (Spending).
//   returned_externally  the admin confirms the money went back to the payer outside SplitRush;
//                        nothing is credited and any review hold is released.
// The amount is never typed by anyone: it is what Flutterwave verified (re-checked for seat payments).
const db = require('../config/database');
const flw = require('../config/flutterwave');
const C = require('../config/constants');
const ledger = require('./ledgerService');
const { AppError } = require('../utils/errors');
const { toKobo } = require('../utils/money');
const { audit } = require('../utils/audit');
const { notify } = require('./notificationService');

const ACTIONS = ['credit_wallet', 'returned_externally'];

async function listHeld() {
  const { rows: payments } = await db.query(
    `SELECT p.id, p.amount, p.virtual_account_amount, p.received_amount, p.currency, p.created_at, p.flutterwave_reference,
            p.purpose, u.id AS user_id, u.full_name AS payer, u.email AS payer_email, sv.name AS service_name
       FROM payments p JOIN users u ON u.id = p.user_id
       LEFT JOIN subscriptions s ON s.id = p.subscription_id LEFT JOIN services sv ON sv.id = s.service_id
      WHERE p.status = 'flagged' ORDER BY p.created_at`);
  const { rows: deposits } = await db.query(
    `SELECT a.id, a.amount, a.provider_amount, a.failure_reason, a.created_at, a.paid_at, a.tx_ref,
            u.id AS user_id, u.full_name AS payer, u.email AS payer_email,
            (SELECT t.amount FROM wallet_transactions t WHERE t.reference = 'FUND-HOLD-' || a.id) AS held_amount
       FROM wallet_funding_attempts a JOIN users u ON u.id = a.user_id
      WHERE a.status = 'manual_review' ORDER BY a.created_at`);
  return { payments, deposits };
}

// Re-asks Flutterwave about a reference. Uncertain answers stop the action (never guessed).
async function verifiedTransfer(txRef, currency = 'NGN') {
  let v;
  try { v = await flw.verifyByReference(txRef); } catch {
    throw new AppError(502, 'Flutterwave could not be reached to confirm this transfer. Try again in a few minutes.', 'VERIFY_UNCERTAIN');
  }
  if (!v || v.status !== 'successful' || v.tx_ref !== txRef || v.currency !== currency) {
    throw new AppError(409, 'Flutterwave does not show a successful transfer for this reference, so nothing can be credited.', 'NOT_VERIFIED');
  }
  const amount = toKobo(v.amount);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new AppError(409, 'Flutterwave returned an unusable amount.', 'NOT_VERIFIED');
  return { amount, providerId: String(v.id || v.flw_ref || '') };
}

async function creditWallet(c, { userId, amount, reference, description, ledgerType, refType, refId, fromProvider }) {
  await c.query(`INSERT INTO wallets(user_id,currency) VALUES ($1,'NGN') ON CONFLICT (user_id) DO NOTHING`, [userId]);
  const { rows: [wallet] } = await c.query('SELECT id FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
  const inserted = await c.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
     VALUES ($1,$2,'funding',$3,'NGN','successful',$4,$5,$6,$7) ON CONFLICT(reference) DO NOTHING RETURNING id`,
    [wallet.id, userId, amount, reference, refType, refId, description]);
  if (!inserted.rowCount) throw new AppError(409, 'This transfer was already credited.');
  await c.query('UPDATE wallets SET available_balance=available_balance+$2,updated_at=now() WHERE id=$1', [wallet.id, amount]);
  // Money verified now (not booked when it was flagged) enters held customer funds.
  if (fromProvider) await ledger.record(c, { type: ledgerType, refType, refId, from: C.ACCOUNTS.PROVIDER_CLEARING, to: C.ACCOUNTS.HELD, amount });
  return wallet.id;
}

async function resolvePayment(adminId, paymentId, action, note) {
  if (!ACTIONS.includes(action)) throw new AppError(422, 'Unknown action');
  const { rows: [pre] } = await db.query('SELECT id, status, flutterwave_reference, currency FROM payments WHERE id=$1', [paymentId]);
  if (!pre) throw new AppError(404, 'Payment not found');
  if (pre.status !== 'flagged') throw new AppError(409, 'This payment is not waiting for review');
  // Verify BEFORE the transaction (no row lock is held during a network call).
  const verified = action === 'credit_wallet' ? await verifiedTransfer(pre.flutterwave_reference, pre.currency) : null;
  return db.withTransaction(async (c) => {
    const { rows: [p] } = await c.query('SELECT * FROM payments WHERE id=$1 FOR UPDATE', [paymentId]);
    if (p.status !== 'flagged') throw new AppError(409, 'This payment was already resolved');
    if (verified) {
      await creditWallet(c, {
        userId: p.user_id, amount: verified.amount, reference: `PAYCREDIT-${p.id}`, refType: 'payment', refId: p.id,
        description: 'Bank transfer credited to your wallet after review', ledgerType: 'flagged_payment_credited', fromProvider: true,
      });
    }
    await c.query(
      `UPDATE payments SET status='refunded', needs_manual_review=false, received_amount=COALESCE($2, received_amount),
              resolution=$3, resolved_by=$4, resolved_at=now(), resolution_note=$5 WHERE id=$1`,
      [p.id, verified ? verified.amount : null, action === 'credit_wallet' ? 'credited_to_wallet' : 'returned_externally', adminId, note]);
    await audit(c, { userId: adminId, action: `payment.review_${action}`, entityType: 'payment', entityId: p.id,
      details: { amount: verified ? verified.amount : null, note } });
    await notify(c, p.user_id, 'payment_review_resolved', action === 'credit_wallet'
      ? 'We checked your bank transfer and added it to your SplitRush wallet.'
      : 'We checked your bank transfer and returned the money to you outside SplitRush. Contact support if you have questions.',
      { paymentId: p.id });
    return { id: p.id, status: 'refunded', resolution: action, credited: verified ? verified.amount : 0 };
  });
}

async function resolveDeposit(adminId, attemptId, action, note) {
  if (!ACTIONS.includes(action)) throw new AppError(422, 'Unknown action');
  const { rows: [pre] } = await db.query('SELECT id, status, tx_ref FROM wallet_funding_attempts WHERE id=$1', [attemptId]);
  if (!pre) throw new AppError(404, 'Wallet deposit not found');
  if (pre.status !== 'manual_review') throw new AppError(409, 'This deposit is not waiting for review');
  // Normally the verified amount was already held (FUND-HOLD-<id>). If nothing could be held (the
  // amount Flutterwave reported was unusable), crediting needs a fresh verification first.
  const { rows: [hold] } = await db.query(`SELECT amount FROM wallet_transactions WHERE reference=$1`, [`FUND-HOLD-${attemptId}`]);
  const verified = action === 'credit_wallet' && !hold ? await verifiedTransfer(pre.tx_ref) : null;
  return db.withTransaction(async (c) => {
    const { rows: [a] } = await c.query('SELECT * FROM wallet_funding_attempts WHERE id=$1 FOR UPDATE', [attemptId]);
    if (a.status !== 'manual_review') throw new AppError(409, 'This deposit was already resolved');
    const { rows: [wallet] } = await c.query('SELECT * FROM wallets WHERE id=$1 FOR UPDATE', [a.wallet_id]);
    const held = hold ? Number(hold.amount) : 0;
    if (held > Number(wallet.funding_hold_balance)) throw new AppError(409, 'The wallet\'s review hold no longer covers this deposit. Check it manually.');
    if (held) {
      await c.query('UPDATE wallets SET funding_hold_balance=funding_hold_balance-$2,updated_at=now() WHERE id=$1', [wallet.id, held]);
    }
    let credited = 0;
    if (action === 'credit_wallet') {
      credited = held || verified.amount;
      // Held money is already in held customer funds; freshly verified money enters it now.
      await creditWallet(c, {
        userId: a.user_id, amount: credited, reference: `FUND-RELEASE-${a.id}`, refType: 'wallet_funding_attempt', refId: a.id,
        description: 'Wallet deposit credited after review', ledgerType: 'wallet_funding_reviewed', fromProvider: !held,
      });
    } else if (held) {
      // Returned outside SplitRush: the held amount leaves held customer funds.
      await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
         VALUES ($1,$2,'funding',$3,'NGN','reversed',$4,'wallet_funding_attempt',$5,'Held deposit returned to you outside SplitRush')
         ON CONFLICT(reference) DO NOTHING`,
        [wallet.id, a.user_id, held, `FUND-RETURN-${a.id}`, a.id]);
      await ledger.record(c, { type: 'wallet_funding_returned', refType: 'wallet', refId: wallet.id, from: C.ACCOUNTS.HELD, to: C.ACCOUNTS.PROVIDER_CLEARING, amount: held });
    }
    await c.query(
      `UPDATE wallet_funding_attempts SET status=$2, resolution=$3, resolved_by=$4, resolved_at=now(), resolution_note=$5, updated_at=now()
        WHERE id=$1`,
      [a.id, action === 'credit_wallet' ? 'successful' : 'returned', action === 'credit_wallet' ? 'credited_to_wallet' : 'returned_externally', adminId, note]);
    await audit(c, { userId: adminId, action: `wallet.funding.review_${action}`, entityType: 'wallet_funding_attempt', entityId: a.id,
      details: { held, credited, note } });
    await notify(c, a.user_id, 'wallet_funding_review_resolved', action === 'credit_wallet'
      ? 'We checked your wallet deposit and added it to your SplitRush wallet.'
      : 'We checked your wallet deposit and returned the money to you outside SplitRush. Contact support if you have questions.',
      { fundingAttemptId: a.id });
    return { id: a.id, status: action === 'credit_wallet' ? 'successful' : 'returned', credited };
  });
}

module.exports = { listHeld, resolvePayment, resolveDeposit, ACTIONS };

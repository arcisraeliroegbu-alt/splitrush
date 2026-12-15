const crypto = require('crypto');
const db = require('../config/database');
const flw = require('../config/flutterwave');
const C = require('../config/constants');
const { AppError } = require('../utils/errors');
const { toKobo, toNaira } = require('../utils/money');
const pricing = require('./pricingService');
const seats = require('./seatService');
const trust = require('./trustService');
const membership = require('./membershipService');
const ledger = require('./ledgerService');
const { serviceAllows, isSecretMethod } = require('../utils/accessMethods');
const { audit } = require('../utils/audit');
const { notify, notifyAdmins } = require('./notificationService');
const payoutAccounts = require('./payoutAccountService');
const MIN_DEPOSIT = 100000;
const MAX_DEPOSIT = 2000000;
const MAX_WALLET_BALANCE = 5000000;
const FUNDING_TTL_SECONDS = 1800;

async function ensureWallet(client, userId) {
  await client.query(
    `INSERT INTO wallets(user_id, currency) VALUES ($1,'NGN')
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]);
  const { rows: [wallet] } = await client.query('SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE', [userId]);
  if (!wallet) throw new AppError(404, 'Wallet not found');
  return wallet;
}

async function getWallet(userId) {
  const wallet = await db.withTransaction((c) => ensureWallet(c, userId));
  const { rows: [dedicated] } = await db.query(
    `SELECT account_number, bank_name, account_name, currency, status
       FROM flutterwave_payout_subaccounts
      WHERE user_id = $1 AND status = 'active'`,
    [userId]);
  const { rows: [pendingFunding] } = await db.query(
    `SELECT COALESCE(sum(amount),0) AS amount
       FROM wallet_funding_attempts
      WHERE user_id=$1 AND status IN ('creating','pending') AND expires_at > now()`,
    [userId]);
  const { rows: transactions } = await db.query(
    `SELECT t.id, t.type, t.amount, t.currency, t.status, t.reference, t.description, t.created_at, t.balance_type,
            sv.name AS service_name
       FROM wallet_transactions t
       LEFT JOIN refunds rf ON t.reference_type = 'refund' AND rf.id = t.reference_id
       LEFT JOIN protected_funds pf ON t.reference_type = 'protected_fund' AND pf.id = t.reference_id
       LEFT JOIN sharer_debts sd ON t.reference_type = 'sharer_debt' AND sd.id = t.reference_id
       LEFT JOIN payments p ON p.id = CASE WHEN t.reference_type = 'payment' THEN t.reference_id
                                           ELSE COALESCE(rf.payment_id, pf.payment_id, sd.payment_id) END
       LEFT JOIN subscriptions s ON s.id = p.subscription_id
       LEFT JOIN services sv ON sv.id = s.service_id
      WHERE t.user_id = $1 ORDER BY t.created_at DESC LIMIT 100`,
    [userId]);
  const { rows: [settling] } = await db.query(
    `SELECT COALESCE(sum(amount),0) AS amount FROM payout_subaccount_fundings
      WHERE user_id=$1 AND status IN ('awaiting_settlement','sweeping')`,
    [userId]);
  const settlingBalance = Number(settling.amount);
  // Which top-up flow the Fund Wallet modal uses. Paystack: a reusable dedicated account, ₦1,000–₦50,000
  // on the amount screen, capped by what the wallet can still take.
  const paystackFunding = require('./paystackFundingService');
  const paystackOn = paystackFunding.enabled();
  const fundingRoom = paystackOn ? await paystackFunding.roomFor(userId) : null;
  return {
    fundingProvider: paystackOn ? 'paystack' : 'flutterwave',
    fundingLimits: paystackOn
      ? { minDeposit: paystackFunding.MIN_DEPOSIT, maxDeposit: paystackFunding.MAX_DEPOSIT, maxBalance: MAX_WALLET_BALANCE, room: fundingRoom }
      : { minDeposit: MIN_DEPOSIT, maxDeposit: MAX_DEPOSIT, maxBalance: MAX_WALLET_BALANCE },
    id: wallet.id,
    currency: wallet.currency,
    availableBalance: Number(wallet.available_balance),            // Spending balance (pays for seats)
    earningsBalance: Number(wallet.earnings_balance),              // released sharer earnings (withdraw only)
    pendingBalance: Number(wallet.pending_balance),
    reservedBalance: Number(wallet.reserved_balance),
    fundingHoldBalance: Number(wallet.funding_hold_balance),
    settlingBalance,                                                   // verified, not yet spendable
    reviewHoldBalance: Math.max(0, Number(wallet.funding_hold_balance) - settlingBalance),
    pendingFundingBalance: Number(pendingFunding.amount),
    limits: { minDeposit: MIN_DEPOSIT, maxDeposit: MAX_DEPOSIT, maxBalance: MAX_WALLET_BALANCE },
    walletCheckoutEnabled: walletCheckoutEnabled(),
    bankTransferEnabled: seatBankTransferEnabled(),
    dedicatedAccountsEnabled: payoutSubaccountsEnabled(),
    virtualAccount: dedicated || null,
    virtualAccountError: null,
    transactions,
  };
}

async function provisionPayoutSubaccount(userId) {
  if (!payoutSubaccountsEnabled()) {
    throw new AppError(503, 'Dedicated Flutterwave wallet accounts are disabled until enabled for this merchant account.', 'PAYOUT_SUBACCOUNTS_DISABLED');
  }
  const client = await db.pool.connect();
  const lockKey = `flutterwave-payout-subaccount:${userId}`;
  let lockAcquired = false;
  let destroyClient = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    lockAcquired = true;

    const { rows: [existing] } = await client.query(
      'SELECT * FROM flutterwave_payout_subaccounts WHERE user_id=$1 FOR UPDATE',
      [userId]);
    if (existing && existing.status === 'active' && existing.account_number) {
      const { account_number, bank_name, account_name, currency, status } = existing;
      return { account_number, bank_name, account_name, currency, status };
    }

    // One subaccount per customer: the advisory lock serialises concurrent requests and the stored
    // account_reference means a retry never creates a second Flutterwave wallet.
    let accountReference = existing && existing.account_reference;
    let accountNumber = existing && existing.account_number;
    let bankName = existing && existing.bank_name;
    let bankCode = existing && existing.bank_code;
    try {
      if (!accountReference) {
        const { rows: [user] } = await client.query('SELECT id, email, full_name FROM users WHERE id = $1', [userId]);
        if (!user) throw new AppError(404, 'User not found');
        await ensureWallet(client, userId);
        const provider = await flw.createPayoutSubaccount({ accountName: user.full_name, email: user.email });
        if (!provider.account_reference || !provider.barter_id || provider.id == null) {
          throw new AppError(502, 'Flutterwave did not return the wallet identifiers', 'PAYOUT_SUBACCOUNT_FAILED');
        }
        await client.query(
          `INSERT INTO flutterwave_payout_subaccounts
             (user_id,provider_id,account_reference,barter_id,account_name,account_number,bank_name,bank_code,status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'creating')
           ON CONFLICT (user_id) DO UPDATE SET
             provider_id=EXCLUDED.provider_id,account_reference=EXCLUDED.account_reference,
             barter_id=EXCLUDED.barter_id,account_name=EXCLUDED.account_name,account_number=EXCLUDED.account_number,
             bank_name=EXCLUDED.bank_name,bank_code=EXCLUDED.bank_code,status='creating',last_error=NULL,updated_at=now()`,
          [userId, String(provider.id), provider.account_reference, provider.barter_id,
            provider.account_name || user.full_name, provider.nuban || null, provider.bank_name || null,
            provider.bank_code || null]);
        accountReference = provider.account_reference;
        accountNumber = provider.nuban || null;
        bankName = provider.bank_name || null;
        bankCode = provider.bank_code || null;
      }
      if (!accountNumber || !bankName) {
        const providerAccount = await flw.getPayoutSubaccountVirtualAccount(accountReference);
        accountNumber = providerAccount.static_account;
        bankName = providerAccount.bank_name;
        bankCode = providerAccount.bank_code || bankCode;
      }
    } catch (error) {
      await client.query(
        `UPDATE flutterwave_payout_subaccounts SET last_error=$2,updated_at=now() WHERE user_id=$1`,
        [userId, String(error.code || error.message).slice(0, 200)]);
      throw error;
    }
    const { rows: [account] } = await client.query(
      `UPDATE flutterwave_payout_subaccounts
          SET account_number=$2,bank_name=$3,bank_code=$4,status='active',last_error=NULL,
              provisioned_at=COALESCE(provisioned_at,now()),last_checked_at=now(),updated_at=now()
        WHERE user_id=$1 RETURNING account_number,bank_name,account_name,currency,status`,
      [userId, accountNumber, bankName, bankCode]);
    await audit(client, { userId, action: 'wallet.payout_subaccount.provisioned', entityType: 'user', entityId: userId });
    return account;
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
      } catch (error) {
        destroyClient = true;
        throw error;
      } finally {
        client.release(destroyClient);
      }
    } else {
      client.release(destroyClient);
    }
  }
}

// Wallet checkout spends the internal ledger balance. Every spendable kobo is already in the
// SplitRush merchant balance (dynamic-account deposits settle there; Payout Subaccount deposits only
// become spendable after a verified sweep), so no provider debit happens at checkout time.
const walletCheckoutEnabled = () => process.env.WALLET_CHECKOUT_ENABLED !== 'false';
// Paying for a seat (join or renewal) by a one-time Flutterwave bank account. Off with
// SEAT_BANK_TRANSFER_ENABLED=false: members then top up their wallet (Paystack) and pay from it. Transfers
// already started keep working (the open account is still shown; reconcile jobs and webhooks still apply).
const seatBankTransferEnabled = () => process.env.SEAT_BANK_TRANSFER_ENABLED !== 'false';
// Moving Payout Subaccount money into the merchant balance (debit_subaccount transfer).
const subaccountSweepEnabled = () => process.env.FLW_PAYOUT_SPENDING_ENABLED === 'true';
const payoutSubaccountsEnabled = () => process.env.FLW_PAYOUT_SUBACCOUNTS_ENABLED === 'true';

// The bank-transfer amount Flutterwave quotes can include its fee (e.g. "102.00" for 100). A verified
// payment is accepted when it equals either what we asked for or what Flutterwave told the customer to pay.
function paidAmountMatches(paidKobo, expectedKobo, quotedKobo) {
  if (!Number.isSafeInteger(paidKobo) || paidKobo <= 0) return false;
  return paidKobo === Number(expectedKobo) || (quotedKobo != null && paidKobo === Number(quotedKobo));
}

// Total value the customer already has (or is about to have) in SplitRush, for the ₦50,000 cap.
const walletTotal = (wallet) => Number(wallet.available_balance) + Number(wallet.pending_balance)
  + Number(wallet.reserved_balance) + Number(wallet.funding_hold_balance);

async function startWalletFunding(userId, amountKobo) {
    if (require('./paystackFundingService').enabled()) {
      throw new AppError(409, 'Wallet top-ups now use your dedicated account. Refresh the page and open Fund wallet again.', 'FUNDING_MOVED');
    }
    if (!Number.isInteger(amountKobo) || amountKobo < MIN_DEPOSIT || amountKobo > MAX_DEPOSIT) {
      throw new AppError(422, 'Wallet deposits must be between ₦1,000 and ₦20,000', 'DEPOSIT_AMOUNT_INVALID');
    }
    if (amountKobo % 100 !== 0) {
      throw new AppError(422, 'Bank transfers must be in whole Naira amounts', 'DEPOSIT_AMOUNT_INVALID');
    }

    const funding = await db.withTransaction(async (c) => {
      const wallet = await ensureWallet(c, userId);
      if (wallet.status !== 'active') throw new AppError(403, 'Wallet is frozen');
      const { rows: [reserved] } = await c.query(
        `SELECT COALESCE(sum(amount),0) AS amount FROM wallet_funding_attempts
          WHERE user_id=$1 AND status IN ('creating','pending') AND expires_at > now()`,
        [userId]);
      if (walletTotal(wallet) + Number(reserved.amount) + amountKobo > MAX_WALLET_BALANCE) {
        throw new AppError(422, 'This deposit would exceed the ₦50,000 wallet balance limit', 'WALLET_LIMIT_EXCEEDED');
      }
      const txRef = `WFD-${crypto.randomUUID()}`;
      const expiresAt = new Date(Date.now() + FUNDING_TTL_SECONDS * 1000);
      const { rows: [attempt] } = await c.query(
        `INSERT INTO wallet_funding_attempts(user_id,wallet_id,tx_ref,amount,expires_at)
         VALUES ($1,$2,$3,$4,$5) RETURNING id,tx_ref,amount,expires_at`,
        [userId, wallet.id, txRef, amountKobo, expiresAt]);
      return { ...attempt, walletId: wallet.id };
    });

    try {
      const { rows: [user] } = await db.query(
        'SELECT email,first_name,last_name,full_name,phone FROM users WHERE id=$1',
        [userId]);
      const [firstName, ...lastParts] = String(user.full_name || '').trim().split(/\s+/);
      const lastName = lastParts.join(' ') || 'Customer';
      const providerAccount = await flw.createDynamicVirtualAccount({
        txRef: funding.tx_ref,
        amount: toNaira(amountKobo),
        currency: 'NGN',
        email: user.email,
        firstName: user.first_name || firstName || 'SplitRush',
        lastName: user.last_name || lastName,
        phone: user.phone,
      });
      const expiry = flw.dynamicAccountExpiry(providerAccount);
      const providerAmountKobo = toKobo(providerAccount.amount || toNaira(amountKobo));
      const accountName = providerAccount.account_name || null;   // not in the documented response; shown only if returned
      if (!Number.isSafeInteger(providerAmountKobo) || providerAmountKobo < amountKobo) {
        throw new AppError(502, 'Flutterwave returned an inconsistent bank-transfer amount', 'BANK_TRANSFER_FAILED');
      }
      await db.withTransaction(async (c) => {
        await c.query(
          `UPDATE wallet_funding_attempts
              SET status='pending',account_number=$2,bank_name=$3,account_name=$4,
                  provider_amount=$5,provider_reference=$6,expires_at=$7,updated_at=now()
            WHERE id=$1 AND status='creating'`,
          [funding.id, providerAccount.account_number, providerAccount.bank_name,
            accountName, providerAmountKobo,
            providerAccount.flw_ref || providerAccount.order_ref || null, expiry]);
        await c.query(
          `INSERT INTO flutterwave_virtual_accounts
             (user_id,wallet_id,account_type,provider_account_id,account_number,bank_name,account_name,
              tx_ref,flw_ref,currency,status,expires_at,provider_payload)
           VALUES ($1,$2,'dynamic',$3,$4,$5,$6,$7,$8,'NGN','active',$9,$10)
           ON CONFLICT (account_number, bank_name) DO UPDATE SET
             user_id=EXCLUDED.user_id,wallet_id=EXCLUDED.wallet_id,provider_account_id=EXCLUDED.provider_account_id,
             account_name=EXCLUDED.account_name,tx_ref=EXCLUDED.tx_ref,flw_ref=EXCLUDED.flw_ref,status='active',
             expires_at=EXCLUDED.expires_at,provider_payload=EXCLUDED.provider_payload,updated_at=now()`,
          [userId, funding.walletId, providerAccount.order_ref || providerAccount.flw_ref || funding.tx_ref,
            providerAccount.account_number, providerAccount.bank_name, accountName,
            funding.tx_ref, providerAccount.flw_ref || null, expiry, providerAccount]);
      });
      return {
        id: funding.id,
        reference: funding.tx_ref,
        amount: funding.amount,
        providerAmount: providerAmountKobo,
        currency: 'NGN',
        accountNumber: providerAccount.account_number,
        bankName: providerAccount.bank_name,
        accountName,
        instructions: providerAccount.note || null,
        expiresAt: expiry,
        status: 'pending',
      };
    } catch (error) {
      await db.query(
        `UPDATE wallet_funding_attempts SET status='failed',failure_reason=$2,updated_at=now()
          WHERE id=$1 AND status='creating'`,
        [funding.id, error.code || 'PROVIDER_ERROR']);
      throw error;
    }
}

async function getWalletFundingStatus(userId, fundingId) {
    const { rows: [attempt] } = await db.query(
      `SELECT id,amount,provider_amount,account_number,bank_name,account_name,status,expires_at
         FROM wallet_funding_attempts WHERE id=$1 AND user_id=$2`,
      [fundingId, userId]);
    if (!attempt) throw new AppError(404, 'Wallet deposit not found');
    if (attempt.status === 'pending' && new Date(attempt.expires_at) <= new Date()) {
      await db.query(
        `UPDATE wallet_funding_attempts SET status='expired',updated_at=now()
          WHERE id=$1 AND status='pending'`,
        [attempt.id]);
      attempt.status = 'expired';
    }
    return {
      id: attempt.id,
      amount: attempt.amount,
      providerAmount: attempt.provider_amount,
      accountNumber: attempt.account_number,
      bankName: attempt.bank_name,
      accountName: attempt.account_name,
      status: attempt.status,
      expiresAt: attempt.expires_at,
    };
}

async function cancelWalletFunding(userId, fundingId) {
    const { rows: [attempt] } = await db.query(
      `UPDATE wallet_funding_attempts
          SET status='cancelled',cancelled_at=now(),updated_at=now()
        WHERE id=$1 AND user_id=$2 AND status IN ('creating','pending')
        RETURNING id,tx_ref`,
      [fundingId, userId]);
    if (!attempt) throw new AppError(409, 'This wallet deposit can no longer be cancelled');
    await db.query(
      `UPDATE flutterwave_virtual_accounts SET status='expired',updated_at=now()
        WHERE tx_ref=$1 AND account_type='dynamic'`,
      [attempt.tx_ref]);
    return { id: attempt.id, status: 'cancelled' };
}

async function debitJoinerWallet(client, { userId, subscriptionId, joinRequestId, termsAccepted, inviteEmail = null }) {
  if (!walletCheckoutEnabled()) {
    throw new AppError(503, 'Wallet checkout is temporarily unavailable. Please pay by bank transfer.', 'WALLET_CHECKOUT_DISABLED');
  }
  if (termsAccepted !== true) throw new AppError(422, 'Accept the subscription sharing terms before continuing');
  const { rows: [sub] } = await client.query(
    `SELECT s.*,sv.status AS service_status,sv.eligibility_status,
            sv.invitation_sharing_allowed,sv.credential_sharing_allowed,sv.invite_link_sharing_allowed,
            op.trust_tier,ou.account_status AS owner_status,p.status AS plan_status,p.max_member_seats,p.sharing_methods,
            (sc.subscription_id IS NOT NULL) AS credentials_ready
       FROM subscriptions s JOIN services sv ON sv.id=s.service_id
       LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
       LEFT JOIN users ou ON ou.id=s.owner_id
       LEFT JOIN subscription_plans p ON p.id=s.plan_id
       LEFT JOIN subscription_credentials sc ON sc.subscription_id=s.id
      WHERE s.id=$1 FOR UPDATE OF s`,
    [subscriptionId]);
  if (!sub) throw new AppError(404, 'Listing not found');
  if (sub.status !== 'active' || sub.approval_status !== 'approved' || sub.service_status !== 'active'
      || sub.eligibility_status !== 'approved' || (sub.plan_id && sub.plan_status !== 'active')) {
    throw new AppError(409, 'Listing is not available');
  }
  if (sub.ownership_type === 'member') {
    if (!sub.trust_tier) throw new AppError(403, 'The listing owner is not eligible to sell');
    trust.assertCanSell(sub.trust_tier);
    trust.assertOwnerActive(sub);
    if (sub.owner_id === userId) throw new AppError(403, 'You cannot join your own listing', 'SELF_DEALING');
  }
  if (!serviceAllows(sub, sub.sharing_method) || (isSecretMethod(sub.sharing_method) && !sub.credentials_ready)) {
    throw new AppError(409, 'Access details are not ready for this listing');
  }
  let reservation;
  if (sub.approval_mode === 'manual') {
    if (sub.ownership_type !== 'member' || !sub.owner_id) throw new AppError(409, 'Official Store listings use automatic fulfilment');
    if (!joinRequestId) throw new AppError(400, 'This listing requires an approved join request');
    const { rows: [jr] } = await client.query(
      `SELECT jr.status, jr.reservation_id, r.status r_status, r.expires_at
         FROM join_requests jr JOIN seat_reservations r ON r.id=jr.reservation_id
        WHERE jr.id=$1 AND jr.user_id=$2 AND jr.subscription_id=$3 FOR UPDATE OF jr`,
      [joinRequestId, userId, subscriptionId]);
    if (!jr || jr.status !== 'approved' || jr.r_status !== 'active' || new Date(jr.expires_at) < new Date()) throw new AppError(409, 'Your approval has expired or is not valid');
    reservation = { id: jr.reservation_id, type: 'payment_hold' };
  } else {
    reservation = await seats.reserveSeat(client, { subscriptionId, userId, type: 'checkout', ttlMs: C.CHECKOUT_HOLD_MS });
  }
  const price = await pricing.getListingPrice(client, subscriptionId);
  const checkout = pricing.joinCheckoutBreakdown(price);
  await ensureWallet(client, userId);
  const { rows: [wallet] } = await client.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
  if (wallet.status !== 'active') throw new AppError(403, 'Wallet is frozen');
  if (wallet.available_balance < checkout.total) throw new AppError(422, 'Insufficient wallet balance', 'INSUFFICIENT_FUNDS');

  // Seat (row-locked above) and wallet (FOR UPDATE) are both held by this transaction, so the
  // debit, the payment record and the membership commit together or not at all. The wallet's
  // CHECK (available_balance >= 0) is the last line of defence against a negative balance.
  const ref = `WAL-${crypto.randomUUID()}`;
  const { rows: [payment] } = await client.query(
    `INSERT INTO payments(user_id,subscription_id,reservation_id,purpose,flutterwave_reference,payment_method,
                          amount,currency,platform_fee,owner_earning,seat_price,status,verified_at,terms_accepted_at,invite_email)
     VALUES ($1,$2,$3,'new',$4,'wallet',$5,$6,$7,$8,$9,'successful',now(),now(),$10) RETURNING *`,
    [userId, subscriptionId, reservation.id, ref, checkout.total, price.currency, checkout.platformFee,
      checkout.ownerEarning, checkout.seatPrice, sub.sharing_method === 'invitation' ? inviteEmail : null]);
  await client.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
     VALUES ($1,$2,'seat_payment',$3,'NGN','successful',$4,'payment',$5,'Subscription seat payment')`,
    [wallet.id, userId, checkout.total, ref, payment.id]);
  await client.query('UPDATE wallets SET available_balance=available_balance-$2, updated_at=now() WHERE id=$1', [wallet.id, checkout.total]);
  await audit(client, {
    userId, action: 'wallet.checkout', entityType: 'payment', entityId: payment.id,
    details: { subscriptionId, seatPrice: checkout.seatPrice, platformFee: checkout.displayPlatformFee, total: checkout.total },
  });
  const m = await membership.activateFromPayment(client, payment, reservation.id);
  return { paymentId: payment.id, status: 'successful', reference: ref, membership: true, membershipId: m.id, membershipStatus: m.status };
}

async function payWithWallet(userId, subscriptionId, joinRequestId, termsAccepted, inviteEmail) {
  return db.withTransaction((c) => debitJoinerWallet(c, { userId, subscriptionId, joinRequestId, termsAccepted, inviteEmail }));
}

function bankTransferResponse(payment, extra = {}) {
  return {
    paymentId: payment.id,
    reference: payment.flutterwave_reference,
    amount: Number(payment.amount),
    seatPrice: payment.seat_price == null ? null : Number(payment.seat_price),
    providerAmount: Number(payment.virtual_account_amount || payment.amount),
    currency: payment.currency,
    bankName: payment.virtual_account_bank,
    accountNumber: payment.virtual_account_number,
    accountName: null,
    instructions: null,
    expiresAt: payment.virtual_account_expiry,
    status: payment.status,
    ...extra,
  };
}

// New seat (subscriptionId) or renewal (options.renewalMembershipId) paid by bank transfer.
async function startDynamicBankTransfer(userId, subscriptionId, joinRequestId, termsAccepted, { inviteEmail = null, renewalMembershipId = null } = {}) {
  const renewal = Boolean(renewalMembershipId);
  if (!renewal && termsAccepted !== true) throw new AppError(422, 'Accept the subscription sharing terms before continuing');
  // Re-opening the modal must not create a second account or try to hold a second seat.
  const { rows: [open] } = await db.query(
    `SELECT p.*, fva.account_name AS va_account_name, fva.provider_payload->>'note' AS va_note,
            s.pricing_model, s.profit_fee_per_seat, s.ownership_type
       FROM payments p
       LEFT JOIN flutterwave_virtual_accounts fva ON fva.tx_ref = p.flutterwave_reference
       LEFT JOIN subscriptions s ON s.id = p.subscription_id
      WHERE p.user_id=$1 AND p.payment_method='bank_transfer'
        AND (CASE WHEN $3::uuid IS NULL THEN p.subscription_id=$2 AND p.purpose='new' ELSE p.membership_id=$3 AND p.purpose='renewal' END)
        AND p.status='pending' AND p.virtual_account_expiry > now()
      ORDER BY p.created_at DESC LIMIT 1`,
    [userId, renewal ? null : subscriptionId, renewalMembershipId]);
  if (open) {
    const checkout = pricing.joinCheckoutBreakdown({
      plan_price: open.seat_price, ownership_type: open.ownership_type || 'member',
      pricing_model: open.pricing_model, profit_fee_per_seat: open.profit_fee_per_seat,
    });
    return bankTransferResponse(open, {
      platformFee: checkout.displayPlatformFee,
      accountName: open.va_account_name || null,
      instructions: open.va_note || null,
      resumed: true,
    });
  }
  if (!seatBankTransferEnabled()) {
    throw new AppError(503, 'Bank transfer is not available. Add money to your wallet and pay from your wallet balance.', 'BANK_TRANSFER_DISABLED');
  }
  const ctx = await db.withTransaction(async (c) => {
    if (renewal) {
      const prep = await prepareRenewal(c, userId, renewalMembershipId);
      if (prep.checkout.total % 100 !== 0) {
        throw new AppError(422, 'Bank-transfer checkout totals must be in whole Naira amounts', 'CHECKOUT_AMOUNT_INVALID');
      }
      const { rows: [user] } = await c.query('SELECT email,full_name,phone FROM users WHERE id=$1', [userId]);
      const txRef = `BTR-${crypto.randomUUID()}`;
      const { rows: [ro] } = await c.query(
        `INSERT INTO renewal_orders(membership_id, user_id, amount, currency, payment_reference) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [prep.m.id, userId, prep.checkout.total, prep.price.currency, txRef]);
      const { rows: [payment] } = await c.query(
        `INSERT INTO payments(user_id,subscription_id,membership_id,reservation_id,renewal_order_id,purpose,flutterwave_reference,payment_method,
                              amount,currency,platform_fee,owner_earning,seat_price,status,terms_accepted_at)
         VALUES ($1,$2,$3,$4,$5,'renewal',$6,'bank_transfer',$7,$8,$9,$10,$11,'initialized',now()) RETURNING *`,
        [userId, prep.m.subscription_id, prep.m.id, prep.reservation ? prep.reservation.id : null, ro.id, txRef,
          prep.checkout.total, prep.price.currency, prep.checkout.platformFee, prep.checkout.ownerEarning, prep.checkout.seatPrice]);
      return { reservation: prep.reservation, price: prep.price, checkout: prep.checkout, user, payment };
    }
    const { rows: [sub] } = await c.query(
      `SELECT s.*,sv.status AS service_status,sv.eligibility_status,ou.account_status AS owner_status
         FROM subscriptions s JOIN services sv ON sv.id=s.service_id LEFT JOIN users ou ON ou.id=s.owner_id
        WHERE s.id=$1 FOR UPDATE OF s`,
      [subscriptionId]);
    if (!sub) throw new AppError(404, 'Listing not found');
    if (sub.status !== 'active' || sub.approval_status !== 'approved'
        || sub.service_status !== 'active' || sub.eligibility_status !== 'approved') {
      throw new AppError(409, 'Listing is not available');
    }
    if (sub.owner_id === userId) throw new AppError(403, 'You cannot join your own listing');
    trust.assertOwnerActive(sub);
    await seats.assertCanStartCheckout(c, userId);
    let reservation;
    if (sub.approval_mode === 'manual') {
      if (!joinRequestId) throw new AppError(400, 'This listing requires an approved join request');
      const { rows: [jr] } = await c.query(
        `SELECT jr.status,r.status r_status,r.expires_at,r.id reservation_id FROM join_requests jr JOIN seat_reservations r ON r.id=jr.reservation_id
         WHERE jr.id=$1 AND jr.user_id=$2 AND jr.subscription_id=$3 FOR UPDATE OF jr`,
        [joinRequestId, userId, subscriptionId]);
      if (!jr || jr.status !== 'approved' || jr.r_status !== 'active' || new Date(jr.expires_at) < new Date()) throw new AppError(409, 'Your approval has expired or is not valid');
      reservation = { id: jr.reservation_id };
    } else {
      reservation = await seats.reserveSeat(c, { subscriptionId, userId, type: 'checkout', ttlMs: C.CHECKOUT_HOLD_MS });
    }
    const price = await pricing.getListingPrice(c, subscriptionId);
    const checkout = pricing.joinCheckoutBreakdown(price);
    if (checkout.total % 100 !== 0) {
      throw new AppError(422, 'Bank-transfer checkout totals must be in whole Naira amounts', 'CHECKOUT_AMOUNT_INVALID');
    }
    const { rows: [user] } = await c.query('SELECT email,full_name,phone FROM users WHERE id=$1', [userId]);
    // The payment row exists BEFORE Flutterwave is called, so a transfer to the account can always be
    // matched by tx_ref and reconciled, even if a later step here fails.
    const txRef = `BT-${crypto.randomUUID()}`;
    const { rows: [payment] } = await c.query(
      `INSERT INTO payments(user_id,subscription_id,reservation_id,purpose,flutterwave_reference,payment_method,
                            amount,currency,platform_fee,owner_earning,seat_price,status,terms_accepted_at,invite_email)
       VALUES ($1,$2,$3,'new',$4,'bank_transfer',$5,$6,$7,$8,$9,'initialized',now(),$10) RETURNING *`,
      [userId, subscriptionId, reservation.id, txRef, checkout.total, price.currency, checkout.platformFee,
        checkout.ownerEarning, checkout.seatPrice, sub.sharing_method === 'invitation' ? inviteEmail : null]);
    return { reservation, price, checkout, user, payment };
  });

  const txRef = ctx.payment.flutterwave_reference;
  let auth;
  try {
    auth = await flw.createDynamicVirtualAccount({
      txRef,
      amount: toNaira(ctx.checkout.total),
      currency: ctx.price.currency,
      email: ctx.user.email,
      firstName: String(ctx.user.full_name || '').split(/\s+/)[0] || 'SplitRush',
      lastName: String(ctx.user.full_name || '').split(/\s+/).slice(1).join(' ') || 'Customer',
      phone: ctx.user.phone,
    });
  } catch (e) {
    // Flutterwave returned an error, so no account exists for this reference: safe to release.
    await db.withTransaction(async (c) => {
      await c.query(`UPDATE payments SET status='failed' WHERE id=$1 AND status='initialized'`, [ctx.payment.id]);
      if (ctx.reservation) await seats.setReservationStatus(ctx.reservation.id, 'cancelled', c);
    });
    throw e;
  }

  let expiry;
  let providerAmountKobo;
  try {
    expiry = flw.dynamicAccountExpiry(auth);
    providerAmountKobo = toKobo(auth.amount || toNaira(ctx.checkout.total));
    if (!Number.isSafeInteger(providerAmountKobo) || providerAmountKobo < ctx.checkout.total) {
      throw new AppError(502, 'Flutterwave returned a transfer amount below the checkout total', 'BANK_TRANSFER_FAILED');
    }
  } catch (e) {
    // The account exists at Flutterwave but its details are unusable. Do not show it to the customer;
    // leave the payment 'initialized' so the reconciliation job still catches any transfer to it.
    await db.query('UPDATE payments SET needs_manual_review=true WHERE id=$1', [ctx.payment.id]);
    throw e;
  }

  await db.withTransaction(async (c) => {
    // Hold the seat for the provider's window. The hard cap leaves room for a slightly late webhook;
    // after it the reservation job reconciles with Flutterwave before releasing anything.
    await c.query(
      `UPDATE seat_reservations SET expires_at=$2, hard_expires_at=GREATEST(hard_expires_at,$3)
        WHERE id=$1 AND status IN ('active','pending_payment_hold')`,
      [ctx.reservation ? ctx.reservation.id : null, expiry, new Date(expiry.getTime() + C.BANK_TRANSFER_GRACE_MS)]);
    await c.query(
      `UPDATE payments SET status='pending',virtual_account_number=$2,virtual_account_bank=$3,
              virtual_account_expiry=$4,virtual_account_amount=$5
        WHERE id=$1 AND status='initialized'`,
      [ctx.payment.id, auth.account_number, auth.bank_name, expiry, providerAmountKobo]);
    await c.query(
      `INSERT INTO flutterwave_virtual_accounts(user_id,wallet_id,account_type,provider_account_id,account_number,bank_name,
                                                account_name,tx_ref,flw_ref,currency,status,expires_at,provider_payload)
       VALUES ($1,NULL,'dynamic',$2,$3,$4,$5,$6,$7,'NGN','active',$8,$9)
       ON CONFLICT (account_number, bank_name) DO UPDATE SET
         user_id=EXCLUDED.user_id,wallet_id=NULL,provider_account_id=EXCLUDED.provider_account_id,
         account_name=EXCLUDED.account_name,tx_ref=EXCLUDED.tx_ref,flw_ref=EXCLUDED.flw_ref,status='active',
         expires_at=EXCLUDED.expires_at,provider_payload=EXCLUDED.provider_payload,updated_at=now()`,
      [userId, auth.order_ref || txRef, auth.account_number, auth.bank_name, auth.account_name || null,
        txRef, auth.flw_ref || null, expiry, auth]);
  });
  return {
    paymentId: ctx.payment.id,
    reference: txRef,
    amount: ctx.checkout.total,
    seatPrice: ctx.checkout.seatPrice,
    platformFee: ctx.checkout.displayPlatformFee,
    providerAmount: providerAmountKobo,
    currency: ctx.price.currency,
    bankName: auth.bank_name,
    accountNumber: auth.account_number,
    accountName: auth.account_name || null,
    instructions: auth.note || null,
    expiresAt: expiry,
    status: 'pending',
    resumed: false,
  };
}

async function cancelBankTransfer(userId, paymentId) {
  return db.withTransaction(async (c) => {
    const { rows: [payment] } = await c.query(
      `SELECT id,reservation_id,flutterwave_reference,status FROM payments
        WHERE id=$1 AND user_id=$2 AND payment_method='bank_transfer' FOR UPDATE`,
      [paymentId, userId]);
    if (!payment) throw new AppError(404, 'Bank-transfer checkout not found');
    if (!['initialized','pending'].includes(payment.status)) {
      throw new AppError(409, 'This bank-transfer checkout can no longer be cancelled');
    }
    await c.query(
      `UPDATE payments SET status='abandoned',cancelled_at=now() WHERE id=$1`,
      [payment.id]);
    if (payment.reservation_id) {
      await c.query(
        `UPDATE seat_reservations SET status='cancelled'
          WHERE id=$1 AND status IN ('active','pending_payment_hold')`,
        [payment.reservation_id]);
    }
    await c.query(
      `UPDATE flutterwave_virtual_accounts SET status='expired',updated_at=now()
        WHERE tx_ref=$1 AND account_type='dynamic'`,
      [payment.flutterwave_reference]);
    return { paymentId: payment.id, status: 'abandoned' };
  });
}

async function processWalletFundingWebhook(data) {
  const txRef = data.tx_ref;
  if (!txRef) return;
  const { rows: [attempt] } = await db.query(
    'SELECT * FROM wallet_funding_attempts WHERE tx_ref=$1',
    [txRef]);
  if (attempt) {
    const verified = data.id
      ? await flw.verifyByTransactionId(data.id)
      : await flw.verifyByReference(txRef);
    if (!verified || verified.status !== 'successful' || verified.tx_ref !== txRef || verified.currency !== 'NGN') return;
    const amount = toKobo(verified.amount);
    const providerTransactionId = verified.id === undefined || verified.id === null
      ? String(verified.flw_ref || '')
      : String(verified.id);
    await db.withTransaction(async (c) => {
      const { rows: [locked] } = await c.query(
        'SELECT * FROM wallet_funding_attempts WHERE id=$1 FOR UPDATE',
        [attempt.id]);
      if (!locked || ['successful','manual_review'].includes(locked.status)) return;
      const { rows: [wallet] } = await c.query(
        'SELECT * FROM wallets WHERE id=$1 FOR UPDATE',
        [locked.wallet_id]);
      if (!wallet) throw new AppError(500, 'Wallet deposit has no associated wallet');
      if (!Number.isSafeInteger(amount) || amount <= 0 || !providerTransactionId) {
        await holdFundingForReview(c, locked, wallet, amount, providerTransactionId, 'invalid_provider_amount');
        return;
      }

      const paidAt = verified.created_at ? new Date(verified.created_at) : null;
      const paidAtKnown = paidAt && Number.isFinite(paidAt.getTime());
      const late = !paidAtKnown || paidAt > new Date(locked.expires_at)
        || (locked.cancelled_at && paidAt > new Date(locked.cancelled_at));
      const { rows: [otherReservations] } = await c.query(
        `SELECT COALESCE(sum(amount),0) AS amount FROM wallet_funding_attempts
          WHERE user_id=$1 AND id<>$2 AND status IN ('creating','pending') AND expires_at > now()`,
        [locked.user_id, locked.id]);
      // The wallet is credited with the deposit we asked for; a fee-inclusive quote is not extra value.
      const creditAmount = Number(locked.amount);
      if (!paidAmountMatches(amount, locked.amount, locked.provider_amount)) {
        await holdFundingForReview(c, locked, wallet, amount, providerTransactionId, 'funding_amount_mismatch');
        return;
      }
      if (walletTotal(wallet) + Number(otherReservations.amount) + creditAmount > MAX_WALLET_BALANCE) {
        await holdFundingForReview(c, locked, wallet, creditAmount, providerTransactionId, 'wallet_limit_exceeded');
        return;
      }
      // A late transfer (after expiry or cancellation) that matches the deposit is still the customer's
      // money: it is credited like any other verified deposit, and labelled so support can see why.

      const reference = `FUND-${providerTransactionId}`;
      const inserted = await c.query(
        `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,
                                         flutterwave_reference,description)
         VALUES ($1,$2,'funding',$3,'NGN','successful',$4,$5,$6)
         ON CONFLICT(reference) DO NOTHING RETURNING id`,
        [locked.wallet_id, locked.user_id, creditAmount, reference, String(verified.flw_ref || verified.id),
          late ? 'Verified wallet funding (received after the account expired or was cancelled)' : 'Verified wallet funding']);
      if (!inserted.rowCount) return;
      await c.query(
        `UPDATE wallets SET available_balance=available_balance+$2,updated_at=now() WHERE id=$1`,
        [locked.wallet_id, creditAmount]);
      // Kept for reconciling with Flutterwave settlements (who bears the fee is not assumed here).
      const providerFee = Number.isFinite(Number(verified.app_fee)) ? toKobo(verified.app_fee) : null;
      await c.query(
        `UPDATE wallet_funding_attempts
            SET status='successful',provider_transaction_id=$2,paid_at=$3,provider_paid_amount=$4,provider_fee=$5,updated_at=now()
          WHERE id=$1`,
        [locked.id, providerTransactionId, paidAtKnown ? paidAt : null, amount, providerFee]);
      await ledger.record(c, {
        type: 'wallet_funding',
        refType: 'wallet',
        refId: locked.wallet_id,
        from: C.ACCOUNTS.PROVIDER_CLEARING,
        to: C.ACCOUNTS.HELD,
        amount: creditAmount,
        currency: 'NGN',
      });
      await audit(c, {
        userId: locked.user_id, action: 'wallet.funding.credited', entityType: 'wallet_funding_attempt',
        entityId: locked.id, details: { amount: creditAmount, paid: amount, late, providerTransactionId },
      });
      await notify(c, locked.user_id, 'wallet_funding', 'Your wallet deposit has been verified.', {
        amount: creditAmount,
        fundingAttemptId: locked.id,
      });
      return;
    });
  }
  // Only dynamic (one-time) deposit accounts exist. Any other tx_ref is a seat payment
  // (paymentService.reconcileByReference handles it) or unknown, and is ignored here.
}

async function holdFundingForReview(client, attempt, wallet, amount, providerTransactionId, reason) {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    await client.query(
      `UPDATE wallet_funding_attempts
          SET status='manual_review',failure_reason=$2,provider_transaction_id=NULL,updated_at=now()
        WHERE id=$1`,
      [attempt.id, reason]);
    await client.query(
      `INSERT INTO risk_flags(subject_type,subject_id,flag_type,source)
       VALUES ('wallet_funding',$1,$2,'walletService')`,
      [attempt.id, reason]);
    return;
  }
  await client.query(
    `UPDATE wallet_funding_attempts
        SET status='manual_review',failure_reason=$2,provider_transaction_id=$3,paid_at=now(),updated_at=now()
      WHERE id=$1`,
    [attempt.id, reason, providerTransactionId || null]);
  await client.query(
    `UPDATE wallets SET funding_hold_balance=funding_hold_balance+$2,updated_at=now() WHERE id=$1`,
    [wallet.id, amount]);
  await client.query(
    `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,
                                     flutterwave_reference,description)
     VALUES ($1,$2,'funding',$3,'NGN','pending',$4,$5,'Verified deposit held for manual review')
     ON CONFLICT(reference) DO NOTHING`,
    [wallet.id, attempt.user_id, amount, `FUND-HOLD-${attempt.id}`, providerTransactionId || attempt.tx_ref]);
  await client.query(
    `INSERT INTO risk_flags(subject_type,subject_id,flag_type,source)
     VALUES ('wallet_funding',$1,$2,'walletService')`,
    [attempt.id, reason]);
  await ledger.record(client, {
    type: 'wallet_funding_manual_review',
    refType: 'wallet',
    refId: wallet.id,
    from: C.ACCOUNTS.PROVIDER_CLEARING,
    to: C.ACCOUNTS.HELD,
    amount,
    currency: 'NGN',
  });
  await notify(client, attempt.user_id,
    'wallet_funding_review',
    'Your transfer was received but needs manual review before it can be used. Contact support if it is not resolved.',
    { fundingAttemptId: attempt.id });
}

// ---------------------------------------------------------------------------------------------
// Payout Subaccount (dedicated account) deposits.
//
// Flutterwave reports a deposit into a customer's subaccount as `transfer.completed` with a
// "PSA_..." reference. That money sits in the customer's subaccount, not in the SplitRush merchant
// balance, so it is NOT spendable until a documented `debit_subaccount` transfer to the merchant ID
// (a "sweep") has been verified as SUCCESSFUL. Until then it is shown as settling.
// ---------------------------------------------------------------------------------------------
const SUBACCOUNT_FUNDING_REF = /^PSA_/i;
const SWEEP_REF_PREFIX = 'PSWEEP-';
const SUBACCOUNT_VERIFY_GIVE_UP_MS = 24 * C.HOUR;

const isSubaccountFundingEvent = (data) => typeof data.reference === 'string' && SUBACCOUNT_FUNDING_REF.test(data.reference);
const isSweepEvent = (data) => typeof data.reference === 'string' && data.reference.startsWith(SWEEP_REF_PREFIX);
const providerSucceeded = (status) => /^successful$/i.test(String(status || ''));
const providerFailed = (status) => /^(failed|reversed|cancelled)$/i.test(String(status || ''));

async function flagSubaccountFunding(client, funding, reason) {
  await client.query(
    `UPDATE payout_subaccount_fundings SET status='manual_review',failure_reason=$2,updated_at=now() WHERE id=$1`,
    [funding.id, reason]);
  await client.query(
    `INSERT INTO risk_flags(subject_type,subject_id,flag_type,source) VALUES ('payout_subaccount_funding',$1,$2,'walletService')`,
    [funding.id, reason]);
  await audit(client, { userId: funding.user_id, action: 'wallet.subaccount_funding.review', entityType: 'payout_subaccount_funding', entityId: funding.id, details: { reason } });
}

// Step 1: store the (signature-verified) notification. The payload is a hint, never proof.
async function recordSubaccountFunding(data) {
  if (data.id == null || !data.reference) return null;
  const { rows: [subaccount] } = data.account_number
    ? await db.query(
      'SELECT user_id, account_reference FROM flutterwave_payout_subaccounts WHERE account_number=$1',
      [String(data.account_number)])
    : { rows: [] };
  const { rows: [wallet] } = subaccount
    ? await db.query('SELECT id FROM wallets WHERE user_id=$1', [subaccount.user_id])
    : { rows: [] };
  const hinted = toKobo(data.amount);
  const { rows: [funding] } = await db.query(
    `INSERT INTO payout_subaccount_fundings(user_id,wallet_id,account_reference,provider_transfer_id,provider_reference,amount,currency)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (provider_transfer_id) DO UPDATE SET updated_at=now()
     RETURNING *`,
    [subaccount ? subaccount.user_id : null, wallet ? wallet.id : null, subaccount ? subaccount.account_reference : null,
      String(data.id), String(data.reference), Number.isSafeInteger(hinted) && hinted >= 0 ? hinted : 0,
      String(data.currency || 'NGN')]);
  await verifySubaccountFunding(funding.id);
  return funding.id;
}

// Step 2: confirm the deposit with Flutterwave (GET /transfers/:id) and hold it as settling.
async function verifySubaccountFunding(fundingId) {
  const { rows: [funding] } = await db.query('SELECT * FROM payout_subaccount_fundings WHERE id=$1', [fundingId]);
  if (!funding || funding.status !== 'received') return funding && funding.status;
  if (!funding.user_id) {
    await db.withTransaction((c) => flagSubaccountFunding(c, funding, 'unmatched_subaccount'));
    return 'manual_review';
  }
  let transfer;
  try {
    transfer = await flw.getTransfer(funding.provider_transfer_id);
  } catch {
    if (Date.now() - new Date(funding.created_at).getTime() > SUBACCOUNT_VERIFY_GIVE_UP_MS) {
      await db.withTransaction((c) => flagSubaccountFunding(c, funding, 'verification_unavailable'));
      return 'manual_review';
    }
    return 'received';                                   // uncertain: the reconciliation job retries
  }
  if (providerFailed(transfer.status)) {
    await db.withTransaction((c) => flagSubaccountFunding(c, funding, `provider_status_${String(transfer.status).toLowerCase()}`));
    return 'manual_review';
  }
  if (!providerSucceeded(transfer.status)) return 'received';
  const amount = toKobo(transfer.amount);
  const matches = String(transfer.reference) === funding.provider_reference
    && String(transfer.currency || '').toUpperCase() === 'NGN'
    && Number.isSafeInteger(amount) && amount > 0;

  const outcome = await db.withTransaction(async (c) => {
    const { rows: [locked] } = await c.query('SELECT * FROM payout_subaccount_fundings WHERE id=$1 FOR UPDATE', [fundingId]);
    if (locked.status !== 'received') return locked.status;
    if (!matches) {
      await flagSubaccountFunding(c, locked, 'verification_mismatch');
      return 'manual_review';
    }
    await c.query(`UPDATE payout_subaccount_fundings SET amount=$2,verified_at=now(),updated_at=now() WHERE id=$1`, [locked.id, amount]);
    const wallet = await ensureWallet(c, locked.user_id);
    // Deposit rules apply to dedicated-account deposits too, but the customer chose the amount, so an
    // out-of-range or over-cap deposit is held for review (and refunded) rather than rejected outright.
    const outOfRange = amount < MIN_DEPOSIT || amount > MAX_DEPOSIT;
    const overCap = walletTotal(wallet) + amount > MAX_WALLET_BALANCE;
    await c.query('UPDATE wallets SET funding_hold_balance=funding_hold_balance+$2,updated_at=now() WHERE id=$1', [wallet.id, amount]);
    await c.query(
      `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,flutterwave_reference,description)
       VALUES ($1,$2,'funding',$3,'NGN','pending',$4,$5,$6) ON CONFLICT(reference) DO NOTHING`,
      [wallet.id, locked.user_id, amount, `PSA-HOLD-${locked.id}`, locked.provider_reference,
        outOfRange || overCap ? 'Dedicated-account deposit held for review' : 'Dedicated-account deposit verified; settling']);
    if (outOfRange || overCap) {
      await flagSubaccountFunding(c, { ...locked, amount }, outOfRange ? 'deposit_out_of_range' : 'wallet_limit_exceeded');
      return 'manual_review';
    }
    await c.query(`UPDATE payout_subaccount_fundings SET status='awaiting_settlement',updated_at=now() WHERE id=$1`, [locked.id]);
    await notify(c, locked.user_id, 'wallet_funding_settling',
      'We received your transfer to your dedicated account. It will be available once it settles.', { fundingId: locked.id });
    return 'awaiting_settlement';
  });
  if (outcome === 'awaiting_settlement') await startSubaccountSweep(fundingId);
  return outcome;
}

// Step 3: move the deposit into the merchant balance (documented debit_subaccount transfer).
async function startSubaccountSweep(fundingId) {
  if (!subaccountSweepEnabled()) return 'awaiting_settlement';
  const merchantId = process.env.FLW_MERCHANT_ID;
  if (!merchantId) return 'awaiting_settlement';
  const funding = await db.withTransaction(async (c) => {
    const { rows: [locked] } = await c.query('SELECT * FROM payout_subaccount_fundings WHERE id=$1 FOR UPDATE', [fundingId]);
    if (!locked || locked.status !== 'awaiting_settlement') return null;
    const { rows: [row] } = await c.query(
      `UPDATE payout_subaccount_fundings SET status='sweeping',sweep_reference=$2,updated_at=now() WHERE id=$1 RETURNING *`,
      [locked.id, `${SWEEP_REF_PREFIX}${locked.id}-${crypto.randomBytes(4).toString('hex')}`]);
    return row;
  });
  if (!funding) return null;
  try {
    const transfer = await flw.createSubaccountTransfer({
      reference: funding.sweep_reference,
      amount: toNaira(Number(funding.amount)),
      accountReference: funding.account_reference,
      merchantId,
    });
    // A queued transfer ("NEW") is not a completed one: the wallet is credited only after verification.
    await db.query(`UPDATE payout_subaccount_fundings SET sweep_transfer_id=$2,updated_at=now() WHERE id=$1`, [funding.id, String(transfer.id)]);
    return 'sweeping';
  } catch (error) {
    await db.withTransaction(async (c) => {
      if (error.code === 'PAYOUT_TRANSFER_REJECTED') {
        // Flutterwave answered and refused: nothing moved, so it is safe to try again later.
        await c.query(
          `UPDATE payout_subaccount_fundings SET status='awaiting_settlement',sweep_reference=NULL,failure_reason=$2,updated_at=now() WHERE id=$1`,
          [funding.id, String(error.message).slice(0, 200)]);
      } else {
        // No answer: the transfer may or may not exist. Never retry blindly.
        await flagSubaccountFunding(c, funding, 'sweep_outcome_unknown');
      }
    });
    return 'failed';
  }
}

// Step 4: credit the wallet once the sweep is verified with Flutterwave.
async function completeSubaccountSweep(fundingId, transferIdHint) {
  const { rows: [funding] } = await db.query('SELECT * FROM payout_subaccount_fundings WHERE id=$1', [fundingId]);
  if (!funding || funding.status !== 'sweeping') return funding && funding.status;
  const transferId = funding.sweep_transfer_id || (transferIdHint != null ? String(transferIdHint) : null);
  if (!transferId) return 'sweeping';
  let transfer;
  try {
    transfer = await flw.getTransfer(transferId);
  } catch { return 'sweeping'; }
  if (String(transfer.reference) !== funding.sweep_reference) {
    await db.withTransaction((c) => flagSubaccountFunding(c, funding, 'sweep_reference_mismatch'));
    return 'manual_review';
  }
  if (providerFailed(transfer.status)) {
    await db.withTransaction((c) => flagSubaccountFunding(c, funding, 'sweep_failed'));
    return 'manual_review';
  }
  if (!providerSucceeded(transfer.status)) return 'sweeping';
  if (toKobo(transfer.amount) !== Number(funding.amount)) {
    await db.withTransaction((c) => flagSubaccountFunding(c, funding, 'sweep_amount_mismatch'));
    return 'manual_review';
  }
  return db.withTransaction(async (c) => {
    const { rows: [locked] } = await c.query('SELECT * FROM payout_subaccount_fundings WHERE id=$1 FOR UPDATE', [fundingId]);
    if (locked.status !== 'sweeping') return locked.status;
    const { rows: [wallet] } = await c.query('SELECT * FROM wallets WHERE id=$1 FOR UPDATE', [locked.wallet_id]);
    const amount = Number(locked.amount);
    await c.query(
      `UPDATE wallets SET funding_hold_balance=funding_hold_balance-$2,available_balance=available_balance+$2,updated_at=now()
        WHERE id=$1`, [wallet.id, amount]);
    await c.query(
      `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,flutterwave_reference,description)
       VALUES ($1,$2,'funding',$3,'NGN','successful',$4,$5,'Dedicated-account deposit available') ON CONFLICT(reference) DO NOTHING`,
      [wallet.id, locked.user_id, amount, `FUND-PSA-${locked.id}`, locked.provider_reference]);
    await c.query(
      `UPDATE payout_subaccount_fundings SET status='credited',sweep_transfer_id=$2,credited_at=now(),updated_at=now() WHERE id=$1`,
      [locked.id, transferId]);
    await ledger.record(c, { type: 'wallet_funding', refType: 'wallet', refId: wallet.id, from: C.ACCOUNTS.PROVIDER_CLEARING, to: C.ACCOUNTS.HELD, amount, currency: 'NGN' });
    await audit(c, { userId: locked.user_id, action: 'wallet.subaccount_funding.credited', entityType: 'payout_subaccount_funding', entityId: locked.id, details: { amount } });
    await notify(c, locked.user_id, 'wallet_funding', 'Your dedicated-account deposit is now available in your wallet.', { fundingId: locked.id });
    return 'credited';
  });
}

// Webhook entry point for `transfer.completed` events that belong to the wallet.
async function handleSubaccountTransferEvent(data) {
  if (isSubaccountFundingEvent(data)) return recordSubaccountFunding(data);
  if (isSweepEvent(data)) {
    const { rows: [funding] } = await db.query('SELECT id FROM payout_subaccount_fundings WHERE sweep_reference=$1', [data.reference]);
    if (funding) return completeSubaccountSweep(funding.id, data.id);
  }
  return null;
}

// Reconciliation for missed webhooks and slow providers. Called by the scheduler.
async function reconcileWalletFunding() {
  // Dynamic-account deposits whose webhook never arrived (or arrived while we were down).
  // Still-payable accounts first, newest first; each record is re-checked at most every few minutes
  // while its account is open and every 30 minutes after; expired or cancelled ones stop after 48h.
  const { rows: attempts } = await db.query(
    `SELECT id, tx_ref FROM wallet_funding_attempts
      WHERE account_number IS NOT NULL
        AND created_at < now() - interval '2 minutes'
        AND ((status IN ('creating','pending') AND created_at > now() - interval '7 days')
          OR (status IN ('expired','cancelled') AND created_at > now() - interval '48 hours'))
        AND (last_reconciled_at IS NULL
          OR last_reconciled_at < now() - CASE WHEN expires_at > now() THEN interval '4 minutes' ELSE interval '30 minutes' END)
      ORDER BY (expires_at > now()) DESC, created_at DESC LIMIT 100`);
  for (const attempt of attempts) {
    try {
      await processWalletFundingWebhook({ tx_ref: attempt.tx_ref });
    } catch (error) {
      console.error('[wallet] funding reconciliation failed', attempt.tx_ref, error.message);
      require('../monitoring').reportBackground(error, 'reconcileWalletFunding', 'reconcile_funding');
    }
    await db.query('UPDATE wallet_funding_attempts SET last_reconciled_at=now() WHERE id=$1', [attempt.id]).catch(() => {});
  }
  await db.query(
    `UPDATE wallet_funding_attempts SET status='expired',updated_at=now()
      WHERE status='pending' AND expires_at < now()`);

  const { rows: fundings } = await db.query(
    `SELECT id,status FROM payout_subaccount_fundings
      WHERE status IN ('received','awaiting_settlement','sweeping') ORDER BY created_at LIMIT 100`);
  for (const funding of fundings) {
    try {
      if (funding.status === 'received') await verifySubaccountFunding(funding.id);
      else if (funding.status === 'awaiting_settlement') await startSubaccountSweep(funding.id);
      else await completeSubaccountSweep(funding.id);
    } catch (error) {
      console.error('[wallet] subaccount funding reconciliation failed', funding.id, error.message);
      require('../monitoring').reportBackground(error, 'reconcileWalletFunding', 'reconcile_subaccount');
    }
  }
}

// ---- Payout account (withdrawals themselves are in withdrawalService, sent with Paystack) -----------
// The withdraw dialog's account: the user's one active payout account (added and changed only in
// Settings), masked, with its review status and the time withdrawals to it open. [] if none.
async function listWithdrawalAccounts(userId) {
  const account = await payoutAccounts.activeAccount(userId);
  return account ? [account] : [];
}

// source: 'spending' (top-ups and refunds) or 'earnings' (released sharer earnings). Agreed: the two
// balances are separate; each withdrawal comes out of exactly one of them.

// ---- Renewals: same price and payment methods as joining (agreed) ---------------------------------
// Seat price + 10% fee on top, sharer keeps the full seat price; paid from the wallet or by bank
// transfer. The renewed month starts right after the current one (or now, if already expired).
async function prepareRenewal(c, userId, membershipId) {
  const { rows: [m] } = await c.query(
    `SELECT m.*,s.status AS listing_status,s.approval_status,s.ownership_type,s.owner_id,s.sharing_method,s.plan_id,
            sv.status AS service_status,sv.eligibility_status,
            sv.invitation_sharing_allowed,sv.credential_sharing_allowed,sv.invite_link_sharing_allowed,
            op.trust_tier,ou.account_status AS owner_status,sp.status AS plan_status,sp.sharing_methods,
            (sc.subscription_id IS NOT NULL) AS credentials_ready
       FROM memberships m JOIN subscriptions s ON s.id=m.subscription_id
       JOIN services sv ON sv.id=s.service_id LEFT JOIN owner_profiles op ON op.user_id=s.owner_id
       LEFT JOIN users ou ON ou.id=s.owner_id
       LEFT JOIN subscription_plans sp ON sp.id=s.plan_id
       LEFT JOIN subscription_credentials sc ON sc.subscription_id=s.id
      WHERE m.id = $1 AND m.user_id = $2 FOR UPDATE OF m`, [membershipId, userId]);
  if (!m) throw new AppError(404, 'Membership not found');
  if (!['active', 'expired', 'closed'].includes(m.status) || !m.delivered_at) throw new AppError(409, 'This membership cannot be renewed right now');
  if (m.listing_status !== 'active' || m.approval_status !== 'approved' || m.service_status !== 'active' || m.eligibility_status !== 'approved'
      || (m.plan_id && m.plan_status !== 'active')) {
    throw new AppError(409, 'This listing is no longer eligible for renewal');
  }
  if (!serviceAllows(m, m.sharing_method) || (m.sharing_methods && !m.sharing_methods.includes(m.sharing_method))) {
    throw new AppError(409, 'This access method is no longer approved for this listing');
  }
  if (isSecretMethod(m.sharing_method) && !m.credentials_ready) throw new AppError(409, 'Access details are not ready for this listing');
  if (m.ownership_type === 'member') {
    if (!m.trust_tier) throw new AppError(403, 'The listing owner is not eligible to sell');
    trust.assertCanSell(m.trust_tier);
    trust.assertOwnerActive(m);
  }
  const { rows: [d] } = await c.query(`SELECT 1 FROM disputes WHERE membership_id = $1 AND status = ANY($2)`, [m.id, C.OPEN_DISPUTE]);
  if (d) throw new AppError(409, 'Resolve the open case before renewing');
  const { rows: [i] } = await c.query(
    `SELECT 1 FROM access_interruptions WHERE membership_id=$1 AND restored_at IS NULL AND joiner_choice IS DISTINCT FROM 'leave'`, [m.id]);
  if (i) throw new AppError(409, 'Resolve the open access problem before renewing');
  const { rows: [pendingRenewal] } = await c.query(
    `SELECT 1 FROM payments WHERE membership_id=$1 AND purpose='renewal' AND status IN ('initialized','pending') AND
            (virtual_account_expiry IS NULL OR virtual_account_expiry > now())`, [m.id]);
  if (pendingRenewal) throw new AppError(409, 'A renewal payment is already in progress');
  let reservation = null;
  if (new Date(m.end_date) <= new Date()) {              // already ended: the seat was released, so reserve again
    reservation = await seats.reserveSeat(c, { subscriptionId: m.subscription_id, userId, type: 'checkout', ttlMs: C.CHECKOUT_HOLD_MS });
  }
  const price = await pricing.getListingPrice(c, m.subscription_id);    // CURRENT price, from the server
  const checkout = pricing.joinCheckoutBreakdown(price);
  return { m, reservation, price, checkout };
}

async function renewalQuote(userId, membershipId) {
  return db.withTransaction(async (c) => {
    const { m, checkout } = await prepareRenewal(c, userId, membershipId);
    throw Object.assign(new Error('quote'), { quote: { membershipId: m.id, seatPrice: checkout.seatPrice, platformFee: checkout.displayPlatformFee, total: checkout.total } });
  }).catch((e) => { if (e.quote) return e.quote; throw e; });   // quote only: the transaction is rolled back (no seat held)
}

async function renewWithWallet(userId, membershipId) {
  if (!walletCheckoutEnabled()) throw new AppError(503, 'Wallet payments are temporarily unavailable. Please pay by bank transfer.', 'WALLET_CHECKOUT_DISABLED');
  return db.withTransaction(async (c) => {
    const { m, reservation, price, checkout } = await prepareRenewal(c, userId, membershipId);
    await ensureWallet(c, userId);
    const { rows: [wallet] } = await c.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
    if (wallet.status !== 'active') throw new AppError(403, 'Wallet is frozen');
    if (wallet.available_balance < checkout.total) throw new AppError(422, 'Insufficient wallet balance', 'INSUFFICIENT_FUNDS');
    const ref = `WREN-${crypto.randomUUID()}`;
    const { rows: [ro] } = await c.query(
      `INSERT INTO renewal_orders(membership_id, user_id, amount, currency, payment_reference) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [m.id, userId, checkout.total, price.currency, ref]);
    const { rows: [payment] } = await c.query(
      `INSERT INTO payments(user_id,subscription_id,membership_id,reservation_id,renewal_order_id,purpose,flutterwave_reference,payment_method,
                            amount,currency,platform_fee,owner_earning,seat_price,status,verified_at,terms_accepted_at)
       VALUES ($1,$2,$3,$4,$5,'renewal',$6,'wallet',$7,$8,$9,$10,$11,'successful',now(),now()) RETURNING *`,
      [userId, m.subscription_id, m.id, reservation ? reservation.id : null, ro.id, ref, checkout.total, price.currency,
        checkout.platformFee, checkout.ownerEarning, checkout.seatPrice]);
    await c.query(
      `INSERT INTO wallet_transactions(wallet_id,user_id,type,amount,currency,status,reference,reference_type,reference_id,description)
       VALUES ($1,$2,'seat_payment',$3,'NGN','successful',$4,'payment',$5,'Subscription renewal')`,
      [wallet.id, userId, checkout.total, ref, payment.id]);
    await c.query('UPDATE wallets SET available_balance=available_balance-$2, updated_at=now() WHERE id=$1', [wallet.id, checkout.total]);
    await audit(c, { userId, action: 'wallet.renewal', entityType: 'payment', entityId: payment.id, details: { membershipId: m.id, total: checkout.total } });
    await membership.extendFromRenewal(c, payment, reservation ? reservation.id : null);
    return { paymentId: payment.id, status: 'successful', membershipId: m.id };
  });
}

module.exports = {
  MIN_DEPOSIT,
  MAX_DEPOSIT,
  MAX_WALLET_BALANCE,
  walletTotal,
  ensureWallet,
  getWallet,
  provisionPayoutSubaccount,
  startWalletFunding,
  getWalletFundingStatus,
  cancelWalletFunding,
  payWithWallet,
  startDynamicBankTransfer,
  seatBankTransferEnabled,
  cancelBankTransfer,
  processWalletFundingWebhook,
  handleSubaccountTransferEvent,
  verifySubaccountFunding,
  startSubaccountSweep,
  completeSubaccountSweep,
  reconcileWalletFunding,
  paidAmountMatches,
  listWithdrawalAccounts,
  renewalQuote,
  renewWithWallet,
};

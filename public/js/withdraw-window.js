// The Withdraw window (design/WITHDRAWALS.md Part 4, §5.1, §10.2) on Earnings and Transactions.
// GET /api/wallet/withdraw/status decides which steps appear; this script only chooses screens. Every
// rule (balance, limits, PIN, account, cooldowns) is re-checked by the server when the withdrawal is
// confirmed. Amounts, fees and names shown come from the server. The PIN, password, code and account
// number live only in the open form and are cleared when the window closes; nothing is stored.
// Fires `splitrush:withdrawal-requested` ({ message }) so the page can refresh.
(() => {
  const dialog = document.querySelector('[data-withdraw-window]');
  if (!dialog || !window.SplitRushFlow) return;
  const { api, clearErrors, showError, fieldError, busy, confirmIt, wireConfirmBlocks, bankPicker } = window.SplitRushFlow;
  const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  const $ = (sel) => dialog.querySelector(sel);
  const views = {};
  dialog.querySelectorAll('[data-ww-view]').forEach((el) => { views[el.dataset.wwView] = el; });
  const title = $('[data-ww-title]');
  const stepLabel = $('[data-ww-step]');
  const TITLES = {
    loading: 'Withdraw', blocked: 'Withdraw', legal: 'Your legal name', bank: 'Add your bank account', name: 'Confirm account name',
    confirm: "Confirm it's you", pin: 'Create your withdrawal PIN', amount: 'How much?', review: 'Review your withdrawal', done: 'Withdraw',
  };

  let st = null;              // the status payload
  let plan = [];              // the steps of the current flow (for "Step x of y")
  let trail = [];             // views to go back to
  let current = 'loading';
  let preview = null;         // the bank's answer for the account being added
  let isChange = false;
  let grantCoversPin = false; // a payout_account confirmation in this window also covers setting the PIN (§4A.2)
  let quote = null;
  let idempotencyKey = null;  // made when the review screen loads (§5.1)
  let confirming = false;     // a withdrawal request is in flight: no closing
  let source = 'earnings';

  // ---- Showing views --------------------------------------------------------------------------------
  function show(name, { push = true } = {}) {
    if (push && current !== name && !['loading', 'blocked', 'done'].includes(current)) trail.push(current);
    current = name;
    Object.entries(views).forEach(([key, el]) => { el.hidden = key !== name; });
    title.textContent = TITLES[name];
    const index = plan.indexOf(name);
    stepLabel.hidden = index < 0 || plan.length < 2;
    stepLabel.textContent = index < 0 ? '' : `Step ${index + 1} of ${plan.length}`;
    views[name].querySelectorAll('[data-ww-back]').forEach((b) => { b.hidden = !trail.length; });
    if (views[name].tagName === 'FORM') clearErrors(views[name]);
    const focusable = views[name].querySelector('input:not([type="hidden"]):not([type="radio"]):not([hidden]), select, [data-ww-name-continue], [data-ww-blocked-action]:not([hidden]), [data-ww-close]');
    if (focusable && !focusable.closest('[hidden]')) focusable.focus();
  }
  function back() {
    const previous = trail.pop();
    if (previous === 'amount') toAmount();          // back from "Change account": the withdraw steps again
    else if (previous) show(previous, { push: false });
  }
  dialog.querySelectorAll('[data-ww-back]').forEach((b) => b.addEventListener('click', back));

  // A message instead of the amount step (§4.5). action: { label, run } or { label, href }.
  function blocked(message, action) {
    $('[data-ww-blocked-text]').textContent = message;
    const button = $('[data-ww-blocked-action]');
    const link = $('[data-ww-blocked-link]');
    button.hidden = !(action && action.run);
    link.hidden = !(action && action.href);
    if (action && action.run) { button.textContent = action.label; button.onclick = action.run; }
    if (action && action.href) { link.textContent = action.label; link.href = action.href; }
    plan = [];
    trail = [];
    show('blocked', { push: false });
  }
  function done(message) {
    $('[data-ww-done-text]').textContent = message;
    plan = [];
    trail = [];
    show('done', { push: false });
  }

  // ---- Opening and deciding the steps (§4.4) -------------------------------------------------------
  const open = () => (typeof dialog.showModal === 'function' ? dialog.showModal() : dialog.setAttribute('open', ''));
  function close() {
    if (confirming) return;
    if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open');
  }
  dialog.querySelectorAll('[data-ww-close]').forEach((b) => b.addEventListener('click', close));
  // Esc closes, except while a withdrawal is being confirmed (§10.2).
  dialog.addEventListener('cancel', (event) => { if (confirming) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    dialog.querySelectorAll('input[type="password"], [name="accountNumber"], [name="code"], [name="amount"]').forEach((i) => { i.value = ''; });
    preview = null; quote = null; idempotencyKey = null; grantCoversPin = false;
  });

  async function loadStatus() {
    st = await api('/api/wallet/withdraw/status');
    // "Confirm it's you" shows the part the server asks for (password, or a code for Google-only accounts).
    dialog.querySelectorAll('[data-confirm-block]').forEach((block) => {
      const resetWithPassword = block.dataset.purpose === 'pin_reset' && st.confirmMethod === 'password';
      block.querySelector('[data-confirm-part="password"]').hidden = st.confirmMethod !== 'password';
      block.querySelector('[data-confirm-part="code"]').hidden = st.confirmMethod === 'password' && !resetWithPassword;
    });
    return st;
  }

  async function start(chosenSource) {
    source = chosenSource;
    plan = [];
    trail = [];
    $('[data-ww-loading]').textContent = 'Loading…';
    $('[data-ww-retry-row]').hidden = true;
    show('loading', { push: false });
    open();
    try { await loadStatus(); } catch (error) {
      if (error.code === 'SIGNED_OUT') return;
      $('[data-ww-loading]').textContent = error.message;
      $('[data-ww-retry-row]').hidden = false;
      $('[data-ww-retry]').focus();
      return;
    }
    route();
  }
  $('[data-ww-retry]').addEventListener('click', () => start(source));

  function route() {
    const r = st.blockReason;
    const reAdd = (label) => ({ label, run: () => startAccount() });
    if (r === 'admin') return blocked("Admin accounts can't make withdrawals.");
    if (r === 'inflight') return blocked("You already have a withdrawal in progress. You can make another once it's complete.");
    if (r === 'account_review') {
      return blocked("Your payout account is being reviewed. You can withdraw once it's approved.", reAdd('Use a different account'));
    }
    if (!st.payoutAccount) {
      if (st.rejectedAccount) {
        const reason = st.rejectedAccount.reason ? `: ${st.rejectedAccount.reason}` : '';
        return blocked(`We couldn't approve your payout account${reason}. Please add a bank account in your own name.`, reAdd('Add account'));
      }
      return startAccount();
    }
    if (r === 'account_update') return blocked('Please add your bank account again so we can send withdrawals to it.', reAdd('Add bank account'));
    if (r === 'pin_locked') {
      return blocked('Your withdrawal PIN is locked after too many wrong attempts. Reset your PIN to continue.', { label: 'Reset PIN', href: '/home/settings/security' });
    }
    if (r === 'debt') {
      return blocked(`Withdrawals are paused until the ${naira(st.owedKobo)} you owe SplitRush is cleared.`, { label: 'See what you owe', href: '/home/earnings' });
    }
    if (r === 'security_change') return blocked(`Because your account details were recently changed, withdrawals are paused until ${st.blockedUntilText}.`);
    if (r === 'payout_change') return blocked(`For your security, withdrawals to your new account are available from ${st.blockedUntilText}.`);
    if (!st.hasPin) {
      plan = ['pin', 'amount', 'review'];
      return startPin(false);
    }
    plan = ['amount', 'review'];
    return toAmount();
  }

  // ---- Bank account: legal name → bank → name check → confirm it's you (§4.1 steps 1–4, §4.3) --------
  const bankForm = views.bank;
  const banks = bankPicker($('[data-ww-bank-select]'), $('[data-ww-bank-search]'), (message) => { bankForm.querySelector('[data-form-error]').textContent = message; });
  bankForm.accountNumber.addEventListener('input', () => { bankForm.accountNumber.value = bankForm.accountNumber.value.replace(/\D/g, '').slice(0, 10); });

  function startAccount(fromAmount = false) {
    isChange = Boolean(st.payoutAccount && st.payoutAccount.status === 'verified');
    preview = null;
    bankForm.reset();
    banks.reset();
    banks.load();
    const tail = isChange ? [] : [...(st.hasPin ? [] : ['pin']), 'amount', 'review'];
    plan = [...(st.legalNameSet ? [] : ['legal']), 'bank', 'name', 'confirm', ...tail];
    trail = fromAmount ? ['amount'] : [];
    if (fromAmount) current = 'amount';
    show(st.legalNameSet ? 'bank' : 'legal', { push: false });
  }

  views.legal.addEventListener('submit', (event) => {
    event.preventDefault();
    const form = views.legal;
    clearErrors(form);
    const legalName = form.legalName.value.trim().replace(/\s+/g, ' ');
    if (legalName.length < 2 || legalName.split(' ').length < 2) return fieldError(form, 'legalName', 'Enter at least your first and last name.');
    return busy(form.querySelector('[type="submit"]'), async () => {
      try {
        await api('/api/settings/legal-name', 'PUT', { legalName });
        st.legalNameSet = true;
        show('bank');
      } catch (error) {
        if (['LEGAL_NAME_INVALID', 'LEGAL_NAME_UNCHANGED'].includes(error.code)) fieldError(form, 'legalName', error.message); else showError(form, error);
      }
    });
  });

  bankForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearErrors(bankForm);
    const bankCode = bankForm.bankCode.value;
    const accountNumber = bankForm.accountNumber.value.trim();
    if (!bankCode) return fieldError(bankForm, 'bankCode', 'Choose your bank.');
    if (!/^\d{10}$/.test(accountNumber)) return fieldError(bankForm, 'accountNumber', 'Enter your 10-digit account number.');
    return busy(bankForm.querySelector('[type="submit"]'), async () => {
      try {
        preview = await api('/api/settings/payout-account/resolve', 'POST', { bankCode, accountNumber });
        preview.bankCode = bankCode;
        $('[data-ww-name]').textContent = preview.accountName;
        $('[data-ww-name-bank]').textContent = preview.bankName;
        $('[data-ww-name-number]').textContent = preview.maskedNumber;
        const mismatch = $('[data-ww-name-mismatch]');
        mismatch.textContent = preview.message || '';
        mismatch.hidden = !preview.message;
        show('name');
      } catch (error) {
        if (error.code === 'LEGAL_NAME_REQUIRED') { st.legalNameSet = false; show('legal'); return; }
        showError(bankForm, error);
      }
    });
  });

  $('[data-ww-name-continue]').addEventListener('click', () => {
    $('[data-ww-confirm-summary]').textContent = `${preview.bankName} · ${preview.maskedNumber} · ${preview.accountName}`;
    $('[data-ww-confirm-hint]').textContent = isChange
      ? `For your security, withdrawals to a changed account start ${st.changeHoldHours} hours after you save it. We'll email you about this change.`
      : "We'll email you to confirm this account was added.";
    show('confirm');
  });

  views.confirm.addEventListener('submit', (event) => {
    event.preventDefault();
    const form = views.confirm;
    clearErrors(form);
    return busy(form.querySelector('[type="submit"]'), async () => {
      if (!(await confirmIt(form, 'payout_account', st.confirmMethod))) return;
      let result;
      try {
        result = await api('/api/settings/payout-account', 'POST', { bankCode: preview.bankCode, accountNumber: bankForm.accountNumber.value.trim() });
      } catch (error) { showError(form, error); return; }
      bankForm.accountNumber.value = '';
      // Review needed, or a changed account on hold: the window ends here (§4.1 step 3, §4.3).
      const saved = result.pendingChange || result.account;
      if (result.pendingChange || saved.status !== 'verified') { done(result.message); return; }
      if (saved.onHold) {
        done(`For your security, withdrawals to your new account will be available from ${saved.availableFromText}. We've emailed you about this change.`);
        return;
      }
      grantCoversPin = true;
      try { await loadStatus(); } catch (error) { done(`${result.message} Close this window and open it again to withdraw.`); return; }
      trail = [];
      if (!st.hasPin) startPin(true); else toAmount();
    });
  });

  // ---- PIN (§4.1 step 5, Part 4A) -------------------------------------------------------------------
  const pinForm = views.pin;
  const pinConfirm = $('[data-ww-pin-confirm]');
  const digitsOnly = (input) => input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, Number(input.maxLength) || 4); });
  dialog.querySelectorAll('.withdraw-window__pin').forEach(digitsOnly);

  function startPin(covered) {
    pinForm.reset();
    pinConfirm.hidden = covered && grantCoversPin;
    show('pin', { push: false });
  }
  pinForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearErrors(pinForm);
    const len = Number(pinForm.pin.maxLength) || 4;
    const pin = pinForm.pin.value;
    const confirmPin = pinForm.confirmPin.value;
    if (!new RegExp(`^\\d{${len}}$`).test(pin)) return fieldError(pinForm, 'pin', `Your PIN must be ${len} digits.`);
    if (pin !== confirmPin) return fieldError(pinForm, 'confirmPin', "The PINs don't match.");
    return busy(pinForm.querySelector('[type="submit"]'), async () => {
      if (!pinConfirm.hidden && !(await confirmIt(pinForm, 'pin_set', st.confirmMethod))) return;
      try {
        await api('/api/settings/pin', 'POST', { pin, confirmPin });
        pinForm.reset();
        st.hasPin = true;
        grantCoversPin = false;
        toAmount();
      } catch (error) {
        if (['PIN_INVALID', 'PIN_WEAK'].includes(error.code)) { pinForm.pin.value = ''; pinForm.confirmPin.value = ''; fieldError(pinForm, 'pin', error.message); } else if (error.code === 'PIN_MISMATCH') fieldError(pinForm, 'confirmPin', error.message);
        else if (error.code === 'CONFIRM_REQUIRED') { pinConfirm.hidden = false; showError(pinForm, error); } else if (error.code === 'PIN_EXISTS') { st.hasPin = true; toAmount(); } else showError(pinForm, error);
      }
    });
  });

  // ---- Amount (§5.1) --------------------------------------------------------------------------------
  const amountForm = views.amount;
  const balanceOf = (which) => (which === 'spending' ? st.spendingBalanceKobo : st.availableBalanceKobo);
  const maxFor = (which) => Math.min(balanceOf(which), st.limits.maxKobo, st.limits.remainingTodayKobo);

  function toAmount() {
    const L = st.limits;
    if (L.remainingTodayKobo < L.minKobo) return blocked("You've reached today's withdrawal limit. Try again tomorrow.");
    if (Math.max(st.availableBalanceKobo, st.spendingBalanceKobo) < L.minKobo) return blocked(`You need at least ${naira(L.minKobo)} available to withdraw.`);
    if (!plan.includes('amount')) plan = ['amount', 'review'];
    const a = st.payoutAccount;
    $('[data-ww-to]').textContent = `${a.bankName} ${a.maskedNumber} · ${a.accountName}`;
    $('[data-ww-bal="earnings"]').textContent = naira(st.availableBalanceKobo);
    $('[data-ww-bal="spending"]').textContent = naira(st.spendingBalanceKobo);
    if (balanceOf(source) < L.minKobo) source = source === 'earnings' ? 'spending' : 'earnings';
    amountForm.querySelectorAll('[name="source"]').forEach((r) => { r.checked = r.value === source; });
    const pending = $('[data-ww-pending]');
    pending.hidden = !st.pendingEarningsKobo;
    pending.textContent = `Pending earnings: ${naira(st.pendingEarningsKobo)}. Pending earnings can't be withdrawn yet.`;
    $('[data-ww-payouts-off]').hidden = st.payoutsEnabled;
    renderLimits();
    trail = [];
    return show('amount', { push: false });
  }
  function renderLimits() {
    const L = st.limits;
    const parts = [`Minimum ${naira(L.minKobo)}.`, `You can withdraw up to ${naira(Math.max(0, maxFor(source)))} from this balance right now.`];
    if (L.remainingTodayKobo < L.maxKobo) parts.push(`${naira(L.remainingTodayKobo)} left today.`);
    parts.push('The transfer fee is taken from the amount.');
    $('[data-ww-limits]').textContent = parts.join(' ');
  }
  amountForm.addEventListener('change', (event) => {
    if (event.target.name === 'source') { source = event.target.value; renderLimits(); clearErrors(amountForm); }
  });
  amountForm.amount.addEventListener('input', () => { amountForm.amount.value = amountForm.amount.value.replace(/\D/g, '').slice(0, 9); });
  $('[data-ww-max]').addEventListener('click', () => {
    amountForm.amount.value = String(Math.max(0, Math.floor(maxFor(source) / 100)));
    amountForm.amount.focus();
  });
  $('[data-ww-change-account]').addEventListener('click', () => startAccount(true));

  amountForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearErrors(amountForm);
    const amount = Number(amountForm.amount.value);
    if (!amountForm.amount.value || !Number.isInteger(amount) || amount <= 0) return fieldError(amountForm, 'amount', 'Enter a whole naira amount.');
    if (amount * 100 < st.limits.minKobo) return fieldError(amountForm, 'amount', `The minimum withdrawal is ${naira(st.limits.minKobo)}.`);
    return busy(amountForm.querySelector('[type="submit"]'), async () => {
      try {
        quote = await api('/api/wallet/withdraw/quote', 'POST', { amount, source });
        quote.amount = amount;
        showReview();
      } catch (error) {
        if (['BELOW_MINIMUM', 'ABOVE_MAXIMUM', 'DAILY_LIMIT', 'INSUFFICIENT_FUNDS', 'AMOUNT_INVALID'].includes(error.code)) fieldError(amountForm, 'amount', error.message);
        else showError(amountForm, error);
      }
    });
  });

  // ---- Review and PIN (§5.1 steps 3–4) --------------------------------------------------------------
  const reviewForm = views.review;
  function showReview() {
    const q = quote;
    const set = (key, text) => { $(`[data-ww-q="${key}"]`).textContent = text; };
    set('debit', naira(q.debitKobo));
    set('fee', naira(q.feeKobo));
    set('net', naira(q.netKobo));
    set('source', q.source === 'spending' ? 'Spending balance' : 'Earnings balance');
    set('destination', `${q.destination.bankName} ${q.destination.maskedNumber} · ${q.destination.accountName}`);
    const adjusted = $('[data-ww-q-adjusted]');
    adjusted.hidden = q.debitKobo === q.requestedKobo;
    adjusted.textContent = adjusted.hidden ? '' : `${naira(q.requestedKobo - q.debitKobo)} stays in your balance: it can't be sent together with the fee at this amount.`;
    const review = $('[data-ww-q-review]');
    review.hidden = !q.requiresReview;
    review.textContent = q.requiresReview ? `Withdrawals above ${naira(q.reviewAboveKobo)} are checked by our team before sending. We'll notify you once it's approved.` : '';
    idempotencyKey = crypto.randomUUID();
    reviewForm.pin.value = '';
    show('review');
  }

  reviewForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearErrors(reviewForm);
    const len = Number(reviewForm.pin.maxLength) || 4;
    const pin = reviewForm.pin.value;
    if (!new RegExp(`^\\d{${len}}$`).test(pin)) return fieldError(reviewForm, 'pin', `Enter your ${len}-digit withdrawal PIN.`);
    const submit = reviewForm.querySelector('[type="submit"]');
    return busy(submit, async () => {
      confirming = true;
      reviewForm.querySelectorAll('[data-ww-back]').forEach((b) => { b.disabled = true; });
      dialog.querySelectorAll('[data-ww-close]').forEach((b) => { b.disabled = true; });
      try {
        const result = await api('/api/wallet/withdrawals', 'POST', { amount: quote.amount, source: quote.source, pin }, { 'Idempotency-Key': idempotencyKey });
        reviewForm.pin.value = '';
        const message = result.displayStatus === 'under_review'
          ? `Your withdrawal of ${naira(result.amountKobo)} is under review. Withdrawals above ${naira(quote.reviewAboveKobo)} are checked by our team before sending. We'll notify you once it's approved.`
          : `Your withdrawal of ${naira(result.amountKobo)} is being processed. We'll notify you when it's complete.`;
        confirming = false;
        done(message);
        document.dispatchEvent(new CustomEvent('splitrush:withdrawal-requested', { detail: { message } }));
      } catch (error) {
        reviewForm.pin.value = '';
        confirming = false;
        if (error.code === 'PIN_WRONG') fieldError(reviewForm, 'pin', error.message);
        else if (error.code === 'PIN_LOCKED') blocked('Your withdrawal PIN is locked. Reset it to continue.', { label: 'Reset PIN', href: '/home/settings/security' });
        else if (error.code === 'WITHDRAWAL_IN_PROGRESS') blocked(error.message);
        else showError(reviewForm, error);
      } finally {
        confirming = false;
        reviewForm.querySelectorAll('[data-ww-back]').forEach((b) => { b.disabled = false; });
        dialog.querySelectorAll('[data-ww-close]').forEach((b) => { b.disabled = false; });
      }
    });
  });

  wireConfirmBlocks(dialog);
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-withdraw-open]');
    if (!trigger) return;
    start(trigger.dataset.withdrawSource || dialog.dataset.defaultSource || 'earnings');
  });
})();

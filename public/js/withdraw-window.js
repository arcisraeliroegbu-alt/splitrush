// The Withdraw window (design/WITHDRAWALS.md v2.0 §5, §7) on Earnings, Transactions and Settings.
//   [data-withdraw-open]          Withdraw: (create PIN) -> amount -> review + PIN -> request sent
//   [data-withdraw-account-open]  Bank account: info -> legal name (if missing) -> emailed code ->
//                                 bank details (the server looks up the name) -> result
// GET /api/wallet/withdraw/status decides what to show; every rule is re-checked by the server. Amounts,
// names and limits come from the server. The PIN, code and account number live only in the open form and
// are cleared when the window closes; nothing is stored. Withdrawals are paid by hand.
// Fires `splitrush:withdrawal-requested` / `splitrush:payout-account-saved` ({ message }) so the page can refresh.
(() => {
  const dialog = document.querySelector('[data-withdraw-window]');
  if (!dialog || !window.SplitRushFlow) return;
  const { api, clearErrors, showError, fieldError, busy, confirmIt, wireConfirmBlocks, bankPicker } = window.SplitRushFlow;
  const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const $ = (sel) => dialog.querySelector(sel);
  const views = {};
  dialog.querySelectorAll('[data-ww-view]').forEach((el) => { views[el.dataset.wwView] = el; });
  const title = $('[data-ww-title]');
  const stepLabel = $('[data-ww-step]');
  const TITLES = {
    loading: 'Withdraw', blocked: 'Withdraw', info: 'New bank accounts are usable after 24 hours', legal: 'Your legal name',
    confirm: "Confirm it's you", bank: 'Enter your bank details', result: 'Bank details added!', pin: 'Create your withdrawal PIN',
    amount: 'Withdraw', review: 'Review your withdrawal', sent: 'Request sent',
  };

  let st = null;              // the status payload
  let plan = [];              // steps of the current flow (for "Step x of y")
  let trail = [];             // views to go back to
  let current = 'loading';
  let source = 'earnings';
  let quote = null;
  let idempotencyKey = null;  // made when the review screen loads (§7)
  let confirming = false;     // a withdrawal request is in flight: no closing
  let justConfirmed = false;  // a payout-account confirmation in this window also covers setting the PIN once
  let resendTimer = null;

  // ---- Views --------------------------------------------------------------------------------------------
  function show(name, { push = true } = {}) {
    if (push && current !== name && !['loading', 'blocked', 'result', 'sent'].includes(current)) trail.push(current);
    current = name;
    Object.entries(views).forEach(([key, el]) => { el.hidden = key !== name; });
    title.textContent = TITLES[name];
    const index = plan.indexOf(name);
    stepLabel.hidden = index < 0 || plan.length < 2;
    stepLabel.textContent = index < 0 ? '' : `Step ${index + 1} of ${plan.length}`;
    views[name].querySelectorAll('[data-ww-back]').forEach((b) => { b.hidden = !trail.length; });
    if (views[name].tagName === 'FORM') clearErrors(views[name]);
    const focusable = views[name].querySelector('input:not([type="hidden"]):not([type="radio"]), select, [data-ww-proceed], [data-ww-result-continue], [data-ww-blocked-action]:not([hidden]), [data-ww-close]');
    if (focusable && !focusable.closest('[hidden]')) focusable.focus();
  }
  function back() {
    const previous = trail.pop();
    if (previous) show(previous, { push: false });
  }
  dialog.querySelectorAll('[data-ww-back]').forEach((b) => b.addEventListener('click', back));

  function blocked(message, action) {
    $('[data-ww-blocked-text]').textContent = message;
    const button = $('[data-ww-blocked-action]');
    const link = $('[data-ww-blocked-link]');
    button.hidden = !(action && action.run);
    link.hidden = !(action && action.href);
    if (action && action.run) { button.textContent = action.label; button.onclick = action.run; }
    if (action && action.href) { link.textContent = action.label; link.href = action.href; }
    plan = []; trail = [];
    show('blocked', { push: false });
  }

  // ---- Opening -----------------------------------------------------------------------------------------
  const open = () => (typeof dialog.showModal === 'function' ? dialog.showModal() : dialog.setAttribute('open', ''));
  function close() {
    if (confirming) return;
    if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open');
  }
  dialog.querySelectorAll('[data-ww-close]').forEach((b) => b.addEventListener('click', close));
  dialog.addEventListener('cancel', (event) => { if (confirming) event.preventDefault(); });   // Esc, except mid-confirm
  dialog.addEventListener('close', () => {
    dialog.querySelectorAll('input[type="password"], [name="accountNumber"], [name="code"], [name="amount"]').forEach((i) => { i.value = ''; });
    quote = null; idempotencyKey = null; justConfirmed = false;
    clearInterval(resendTimer);
  });

  async function loadStatus() {
    st = await api('/api/wallet/withdraw/status');
    // The PIN's "Confirm it's you": password for password accounts, an emailed code for Google-only ones.
    const block = $('[data-ww-pin-confirm] [data-confirm-block]');
    block.querySelector('[data-confirm-part="password"]').hidden = st.pinConfirmMethod !== 'password';
    block.querySelector('[data-confirm-part="code"]').hidden = st.pinConfirmMethod === 'password';
    return st;
  }
  async function start(mode, chosenSource) {
    source = chosenSource || dialog.dataset.defaultSource || 'earnings';
    plan = []; trail = [];
    $('[data-ww-loading]').textContent = 'Loading…';
    $('[data-ww-retry-row]').hidden = true;
    show('loading', { push: false });
    open();
    try { await loadStatus(); } catch (error) {
      if (error.code === 'SIGNED_OUT') return;
      $('[data-ww-loading]').textContent = error.message;
      $('[data-ww-retry-row]').hidden = false;
      $('[data-ww-retry]').onclick = () => start(mode, chosenSource);
      return;
    }
    if (mode === 'account') startAccount(); else routeWithdraw();
  }

  // ---- Withdraw (§7) --------------------------------------------------------------------------------------
  function routeWithdraw() {
    const r = st.blockReason;
    if (r === 'no_account' || (r === 'account_review' && st.rejectedAccount)) {
      return blocked(st.blockReasonText, { label: 'Add a bank account', run: () => startAccount() });
    }
    if (r === 'pin_locked') return blocked(st.blockReasonText, { label: 'Reset PIN', href: '/home/settings/security#withdrawal-pin' });
    if (r === 'debt') return blocked(st.blockReasonText, { label: 'See what you owe', href: '/home/earnings' });
    if (r) return blocked(st.blockReasonText);
    if (!st.hasPin) { plan = ['pin', 'amount', 'review']; return startPin(); }
    plan = ['amount', 'review'];
    return toAmount();
  }

  const amountForm = views.amount;
  const balanceOf = (which) => (which === 'spending' ? st.spendingBalanceKobo : st.availableBalanceKobo);
  const maxFor = (which) => Math.min(balanceOf(which), st.limits.maxKobo, st.limits.remainingTodayKobo);
  function toAmount() {
    const a = st.payoutAccount;
    $('[data-ww-to]').textContent = `${a.bankName} ${a.maskedNumber} · ${a.accountName}`;
    $('[data-ww-bal="earnings"]').textContent = naira(st.availableBalanceKobo);
    $('[data-ww-bal="spending"]').textContent = naira(st.spendingBalanceKobo);
    if (balanceOf(source) < st.limits.minKobo) source = source === 'earnings' ? 'spending' : 'earnings';
    amountForm.querySelectorAll('[name="source"]').forEach((r) => { r.checked = r.value === source; });
    renderLimits();
    trail = [];
    if (!plan.includes('amount')) plan = ['amount', 'review'];
    show('amount', { push: false });
  }
  function renderLimits() {
    const L = st.limits;
    $('[data-ww-available]').textContent = `Available: ${naira(balanceOf(source))}`;
    const parts = [`Minimum ${naira(L.minKobo)}.`, `Up to ${naira(Math.max(0, maxFor(source)))} now.`];
    if (L.remainingTodayKobo < L.maxKobo) parts.push(`${naira(L.remainingTodayKobo)} left today.`);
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

  const reviewForm = views.review;
  function showReview() {
    const q = quote;
    const set = (key, text) => { $(`[data-ww-q="${key}"]`).textContent = text; };
    set('amount', naira(q.amountKobo));
    set('fee', naira(q.feeKobo));
    set('payout', naira(q.payoutKobo));
    set('source', q.source === 'spending' ? 'Spending balance' : 'Earnings balance');
    set('destination', `${q.destination.bankName} ${q.destination.maskedNumber} · ${q.destination.accountName}`);
    $('[data-ww-q-time]').textContent = `Withdrawals are paid ${q.payoutTimeText}.`;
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
    return busy(reviewForm.querySelector('[type="submit"]'), async () => {
      confirming = true;
      dialog.querySelectorAll('[data-ww-close], [data-ww-back]').forEach((b) => { b.disabled = true; });
      try {
        const result = await api('/api/wallet/withdrawals', 'POST', { amount: quote.amount, source: quote.source, pin }, { 'Idempotency-Key': idempotencyKey });
        reviewForm.pin.value = '';
        const message = `Your withdrawal of ${naira(result.amountKobo)} has been sent for payment. We'll email you when it's paid. Withdrawals are paid ${quote.payoutTimeText}.`;
        confirming = false;
        $('[data-ww-sent-text]').textContent = message;
        plan = []; trail = [];
        show('sent', { push: false });
        document.dispatchEvent(new CustomEvent('splitrush:withdrawal-requested', { detail: { message } }));
      } catch (error) {
        reviewForm.pin.value = '';
        confirming = false;
        if (error.code === 'PIN_WRONG') fieldError(reviewForm, 'pin', error.message);
        else if (error.code === 'PIN_LOCKED') blocked('Your withdrawal PIN is locked. Reset it to continue.', { label: 'Reset PIN', href: '/home/settings/security#withdrawal-pin' });
        else if (['WITHDRAWAL_IN_PROGRESS', 'WITHDRAWALS_PAUSED', 'SECURITY_COOLDOWN', 'ACCOUNT_COOLING_OFF', 'DEBT_OUTSTANDING'].includes(error.code)) blocked(error.message);
        else showError(reviewForm, error);
      } finally {
        confirming = false;
        dialog.querySelectorAll('[data-ww-close], [data-ww-back]').forEach((b) => { b.disabled = false; });
      }
    });
  });

  // ---- Withdrawal PIN (before the first withdrawal) -----------------------------------------------------
  const pinForm = views.pin;
  const pinConfirm = $('[data-ww-pin-confirm]');
  dialog.querySelectorAll('.withdraw-window__pin').forEach((input) => {
    input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, Number(input.maxLength) || 6); });
  });
  function startPin() {
    pinForm.reset();
    pinConfirm.hidden = justConfirmed;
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
      if (!pinConfirm.hidden && !(await confirmIt(pinForm, 'pin_set', st.pinConfirmMethod))) return;
      try {
        await api('/api/settings/pin', 'POST', { pin, confirmPin });
        pinForm.reset();
        st.hasPin = true;
        justConfirmed = false;
        toAmount();
      } catch (error) {
        if (['PIN_INVALID', 'PIN_WEAK'].includes(error.code)) { pinForm.pin.value = ''; pinForm.confirmPin.value = ''; fieldError(pinForm, 'pin', error.message); } else if (error.code === 'PIN_MISMATCH') fieldError(pinForm, 'confirmPin', error.message);
        else if (error.code === 'CONFIRM_REQUIRED') { pinConfirm.hidden = false; showError(pinForm, error); } else if (error.code === 'PIN_EXISTS') { st.hasPin = true; toAmount(); } else showError(pinForm, error);
      }
    });
  });

  // ---- Bank account (§5) ------------------------------------------------------------------------------------
  function startAccount() {
    plan = ['info', ...(st.legalNameSet ? [] : ['legal']), 'confirm', 'bank'];
    trail = [];
    $('[data-ww-info-text]').textContent = `To keep your money safe, any new bank account you add can be used for withdrawals ${st.accountWaitHours} hours after you add it.`
      + (st.payoutAccount && st.payoutAccount.ready ? ' Your current account keeps working until then.' : '');
    TITLES.info = `New bank accounts are usable after ${st.accountWaitHours} hours`;
    show('info', { push: false });
  }
  $('[data-ww-proceed]').addEventListener('click', () => (st.legalNameSet ? toConfirm() : show('legal')));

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
        toConfirm();
      } catch (error) {
        if (['LEGAL_NAME_INVALID', 'LEGAL_NAME_UNCHANGED'].includes(error.code)) fieldError(form, 'legalName', error.message); else showError(form, error);
      }
    });
  });

  // "Confirm it's you": a code is sent when this step opens; Resend waits 60 seconds.
  const confirmForm = views.confirm;
  const resend = $('[data-ww-resend]');
  function countdown(seconds) {
    clearInterval(resendTimer);
    let left = seconds;
    resend.disabled = true;
    resend.textContent = `Resend in ${left}s`;
    resendTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) { clearInterval(resendTimer); resend.disabled = false; resend.textContent = 'Resend'; } else resend.textContent = `Resend in ${left}s`;
    }, 1000);
  }
  async function sendCode() {
    const sent = $('[data-ww-code-sent]');
    try {
      const result = await api('/api/settings/confirm/code', 'POST', { purpose: 'payout_account' });
      sent.textContent = `${result.message} Enter it below.`;
      countdown(result.resendAfterSeconds || 60);
    } catch (error) {
      if (error.code === 'CODE_TOO_SOON') { sent.textContent = 'We sent you a code a moment ago. Check your email, or ask for a new one shortly.'; countdown(60); } else { sent.textContent = ''; showError(confirmForm, error); resend.disabled = false; resend.textContent = 'Resend'; }
    }
  }
  function toConfirm() {
    confirmForm.reset();
    show('confirm');
    sendCode();
  }
  resend.addEventListener('click', () => busy(resend, sendCode));
  confirmForm.code.addEventListener('input', () => { confirmForm.code.value = confirmForm.code.value.replace(/\D/g, '').slice(0, 6); });
  confirmForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearErrors(confirmForm);
    return busy(confirmForm.querySelector('[type="submit"]'), async () => {
      if (!(await confirmIt(confirmForm, 'payout_account', 'email_code'))) return;
      toBank();
    });
  });

  // Bank details: the server looks the name up once a bank is chosen and 10 digits are entered.
  const bankForm = views.bank;
  const nameBox = $('[data-ww-name]');
  const mismatch = $('[data-ww-name-mismatch]');
  const looking = $('[data-ww-looking]');
  const submitAccount = $('[data-ww-submit-account]');
  const bankInput = $('[data-ww-bank-input]');
  const banks = bankPicker({ input: bankInput, list: $('[data-ww-bank-list]'), value: $('[data-ww-bank-value]') },
    (message) => { bankForm.querySelector('[data-form-error]').textContent = message; });
  let lookup = 0;
  let resolved = null;
  function resetName() {
    resolved = null;
    submitAccount.disabled = true;
    nameBox.hidden = true;
    mismatch.hidden = true;
  }
  async function lookUp() {
    resetName();
    clearErrors(bankForm);
    const bankCode = bankForm.bankCode.value;
    const accountNumber = bankForm.accountNumber.value;
    if (!/^\d{10}$/.test(accountNumber)) return;
    if (!bankCode) {
      // Searching only filters the list: say so instead of doing nothing (no focus move while typing).
      bankForm.querySelector('[data-field-error="bankCode"]').textContent = 'Choose your bank from the list.';
      bankInput.setAttribute('aria-invalid', 'true');
      return;
    }
    const mine = ++lookup;
    looking.hidden = false;
    try {
      const r = await api('/api/settings/payout-account/resolve', 'POST', { bankCode, accountNumber });
      if (mine !== lookup) return;
      resolved = { bankCode, accountNumber };
      nameBox.textContent = `Account name: ${r.accountName}`;
      nameBox.hidden = false;
      mismatch.textContent = r.message || '';
      mismatch.hidden = !r.message;
      submitAccount.disabled = false;
    } catch (error) {
      if (mine !== lookup) return;
      if (error.code === 'LEGAL_NAME_REQUIRED') { st.legalNameSet = false; show('legal'); return; }
      if (error.code === 'BANK_RESOLUTION_FAILED') fieldError(bankForm, 'accountNumber', "We couldn't verify this account. Check the bank and account number.");
      else showError(bankForm, error);
    } finally { if (mine === lookup) looking.hidden = true; }
  }
  bankForm.accountNumber.addEventListener('input', () => {
    bankForm.accountNumber.value = bankForm.accountNumber.value.replace(/\D/g, '').slice(0, 10);
    lookUp();
  });
  bankForm.bankCode.addEventListener('change', lookUp);
  function toBank() {
    bankForm.reset();
    banks.reset();
    banks.load();
    resetName();
    show('bank');
  }
  bankForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!resolved) return;
    clearErrors(bankForm);
    busy(submitAccount, async () => {
      let result;
      try {
        result = await api('/api/settings/payout-account', 'POST', resolved);
      } catch (error) {
        if (error.code === 'CONFIRM_REQUIRED') { trail = ['info']; toConfirm(); showError(confirmForm, { message: 'For your security, please confirm it\'s you again.' }); return; }
        showError(bankForm, error);
        return;
      }
      bankForm.accountNumber.value = '';
      justConfirmed = true;
      const added = result.result === 'added';
      $('[data-ww-result-ok]').hidden = !added;
      TITLES.result = added ? 'Bank details added!' : "We're checking this account.";
      $('[data-ww-result-text]').textContent = result.message;
      plan = []; trail = [];
      show('result', { push: false });
      document.dispatchEvent(new CustomEvent('splitrush:payout-account-saved', { detail: { message: result.message } }));
    });
  });
  $('[data-ww-result-continue]').addEventListener('click', close);

  wireConfirmBlocks(dialog);
  document.addEventListener('click', (event) => {
    const withdraw = event.target.closest('[data-withdraw-open]');
    if (withdraw && !withdraw.disabled) { start('withdraw', withdraw.dataset.withdrawSource); return; }
    const account = event.target.closest('[data-withdraw-account-open]');
    if (account) start('account');
  });
})();

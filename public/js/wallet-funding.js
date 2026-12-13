// Wallet funding (dashboard wallet dialog and the join-checkout modal), in two steps:
//   1. the amount panel ([data-wallet-funding-panel]) inside its host;
//   2. a separate modal ([data-funding-transfer]) with the account to pay into.
//      If the host dialog has data-funding-host="replace" (Home) it closes first; otherwise (join
//      modal) the transfer modal opens on top so the checkout underneath is kept.
// Two providers (wallet.fundingProvider, decided by the server):
//   flutterwave  a one-time account for the exact amount, with a countdown and cancel.
//   paystack     no amount step: the customer's own reusable account (bank, number, name) opens
//                straight away; any amount, any time, no expiry. The first time, a setup step asks
//                for a missing phone number / the updated Terms and waits while Paystack creates it.
// Events:  listens  splitrush:wallet-loaded   {detail: wallet}       -> provider, limits, dedicated account
//          listens  splitrush:funding-suggest {detail: {amount}}     -> prefills a deposit (kobo; Flutterwave)
//          listens  splitrush:fund-open       {detail: {host, amount}} -> Paystack: opens the account for the
//                                                                      panel inside `host` ("send at least" amount)
//          emits    splitrush:wallet-funded                          -> after a VERIFIED deposit
// The server checks every amount and credits the wallet only after the provider verifies the transfer.
(() => {
  const MIN = 1000;
  const FLW_MAX = 20000;
  const PAYSTACK_MAX = 50000;
  const STEP = 1000;
  const PREPARE_POLL_MS = 4000;
  const PREPARE_GIVE_UP_MS = 120000;
  const DEPOSIT_POLL_MS = 8000;
  const DEPOSIT_GIVE_UP_MS = 30 * 60 * 1000;

  const csrfToken = () => document.cookie
    .split('; ')
    .find((cookie) => cookie.startsWith('csrf_token='))
    ?.split('=')[1] || '';

  const formatMoney = (amount) => `₦${(Number(amount) / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
  const naira = (value) => `₦${Number(value).toLocaleString('en-NG')}`;

  async function requestJson(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: { Accept: 'application/json', ...(options.headers || {}) },
    });
    const body = await response.json().catch(() => ({}));
    // Signed in but the email isn't verified yet: go and verify, then come back here.
    if (response.status === 403 && body && body.code === 'EMAIL_NOT_VERIFIED') {
      const here = window.location.pathname + window.location.search;
      window.location.assign(`/home/verify-email?next=${encodeURIComponent(here)}`);
    }
    if (!response.ok) {
      const message = typeof body.message === 'string' ? body.message : body.message?.error;
      const error = new Error(message || body.error || `Request failed (${response.status})`);
      error.code = body.code;
      error.details = body.details;
      throw error;
    }
    return body;
  }
  const postJson = (url, payload) => requestJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
    body: JSON.stringify(payload || {}),
  });

  // Text buttons ("Copy") show "Copied"; icon buttons (.join-copy) turn green for a moment.
  async function copyText(button, text) {
    const label = button.textContent;
    const iconOnly = button.classList.contains('join-copy');
    let ok = true;
    try { await navigator.clipboard.writeText(text); } catch { ok = false; }
    if (iconOnly) {
      button.classList.toggle('is-copied', ok);
      const aria = button.getAttribute('aria-label');
      button.setAttribute('aria-label', ok ? 'Copied' : 'Select to copy');
      window.setTimeout(() => { button.classList.remove('is-copied'); button.setAttribute('aria-label', aria); }, 1600);
    } else {
      button.textContent = ok ? 'Copied' : 'Select to copy';
      window.setTimeout(() => { button.textContent = label; }, 1600);
    }
  }

  const openModal = (dialog) => { if (!dialog.open) { if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', ''); } };
  const closeModal = (dialog) => { if (dialog.open) { if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open'); } };
  const normalizePhone = (value) => {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.startsWith('234')) digits = digits.slice(3);
    if (digits.startsWith('0')) digits = digits.slice(1);
    return digits.slice(0, 10);
  };

  document.querySelectorAll('[data-wallet-funding-panel]').forEach((panel) => {
    const form = panel.querySelector('[data-funding-form]');
    const amount = form.querySelector('[name="amount"]');
    const submit = form.querySelector('[data-funding-submit]');
    const hint = panel.querySelector('[data-funding-hint]');
    const status = panel.querySelector('[data-funding-status]');
    const resume = panel.querySelector('[data-funding-resume]');
    const host = panel.closest('dialog');
    // The transfer modal follows its panel in the markup; it is moved to <body> so it still shows
    // when the host dialog closes (an element inside a closed dialog can't be displayed).
    const transfer = panel.nextElementSibling && panel.nextElementSibling.matches('[data-funding-transfer]')
      ? panel.nextElementSibling : null;
    if (!transfer) return;
    document.body.append(transfer);
    const t = (selector) => transfer.querySelector(selector);
    const title = t('[data-funding-transfer-title]');
    const account = t('[data-funding-account]');
    const setup = t('[data-funding-setup]');
    const setupForm = t('[data-funding-setup-form]');
    const preparing = t('[data-funding-preparing]');
    const transferStatus = t('[data-funding-transfer-status]');
    const cancelConfirm = t('[data-funding-cancel-confirm]');
    const done = t('[data-funding-done]');
    const finish = t('[data-funding-finish]');
    const actions = t('[data-funding-actions]');
    const defaultSubmitLabel = submit.textContent;
    const defaultHint = hint ? hint.textContent : '';
    const defaultResumeLabel = resume.textContent;
    let mode = 'flutterwave';
    let max = FLW_MAX;
    let atLimit = false;
    let activeFundingId = null;        // Flutterwave attempt id, or 'paystack' while waiting on the account
    let finished = false;
    let pollTimer = null;
    let countdownTimer = null;
    let expiresAt = null;
    let accountHint = null;            // Paystack: kobo the join modal says is still needed for a seat
    let baseline = null;               // Paystack: wallet history ids before the transfer
    let watchStarted = 0;

    const setPanelStatus = (message, state) => {
      status.textContent = message;
      if (state) status.dataset.state = state;
      else delete status.dataset.state;
    };
    const setStatus = (message, state) => {
      transferStatus.textContent = message;
      if (state) transferStatus.dataset.state = state;
      else delete transferStatus.dataset.state;
    };

    // ---- Step 1: amount (stepper, presets, typed value) -------------------------------------------
    const syncAmount = () => {
      const value = Number(amount.value);
      amount.style.width = `${Math.max(String(amount.value || '').length, 1) + 0.2}ch`;
      panel.querySelectorAll('[data-funding-preset]').forEach((button) => {
        const preset = Number(button.dataset.fundingPreset);
        button.setAttribute('aria-pressed', String(preset === value));
        button.disabled = preset > max;
      });
      panel.querySelectorAll('[data-funding-step]').forEach((button) => {
        const step = Number(button.dataset.fundingStep);
        button.disabled = step < 0 ? !(value > MIN) : !(value < max);
      });
    };
    const setAmount = (value) => {
      amount.value = String(Math.min(max, Math.max(MIN, Math.round(value))));
      syncAmount();
    };
    panel.querySelectorAll('[data-funding-preset]').forEach((button) => {
      button.addEventListener('click', () => setAmount(Number(button.dataset.fundingPreset)));
    });
    panel.querySelectorAll('[data-funding-step]').forEach((button) => {
      button.addEventListener('click', () => {
        const current = Number(amount.value);
        const step = Number(button.dataset.fundingStep);
        // Steps land on whole thousands: 4,500 + 1,000 -> 5,000; 4,500 - 1,000 -> 4,000.
        const base = Number.isFinite(current) && current > 0 ? current : MIN;
        setAmount(step > 0 ? Math.floor(base / STEP) * STEP + STEP : Math.ceil(base / STEP) * STEP - STEP);
      });
    });
    amount.addEventListener('input', syncAmount);
    syncAmount();

    // Provider and limits come from the server's wallet response.
    function applyWallet(wallet) {
      mode = wallet.fundingProvider === 'paystack' ? 'paystack' : 'flutterwave';
      if (mode === 'paystack') {
        const room = Number(wallet.fundingLimits && wallet.fundingLimits.room);
        const roomNaira = Number.isFinite(room) ? Math.floor(room / 100) : PAYSTACK_MAX;
        atLimit = roomNaira < MIN;
        max = Math.max(MIN, Math.min(PAYSTACK_MAX, roomNaira));
        submit.textContent = 'Continue';
        resume.textContent = 'View your account details';
        if (hint) {
          hint.textContent = atLimit
            ? 'Your wallet is at its ₦50,000 limit. Spend some of your balance before adding more.'
            : `Add between ₦1,000 and ${naira(max)}. Your wallet balance cannot exceed ₦50,000.`;
        }
      } else {
        atLimit = false;
        max = FLW_MAX;
        submit.textContent = defaultSubmitLabel;
        resume.textContent = defaultResumeLabel;
        if (hint) hint.textContent = defaultHint;
      }
      amount.max = String(max);
      submit.disabled = atLimit;
      if (Number(amount.value) > max) setAmount(max);
      else syncAmount();
    }

    document.addEventListener('splitrush:wallet-loaded', (event) => {
      const wallet = event.detail || {};
      applyWallet(wallet);
      const block = panel.querySelector('[data-funding-dedicated]');
      if (!block) return;
      const dedicated = mode === 'flutterwave' && wallet.virtualAccount && wallet.virtualAccount.status === 'active'
        ? wallet.virtualAccount : null;
      block.hidden = !dedicated;
      if (!dedicated) return;
      panel.querySelector('[data-funding-dedicated-bank]').textContent = dedicated.bank_name;
      panel.querySelector('[data-funding-dedicated-number]').textContent = dedicated.account_number;
      panel.querySelector('[data-funding-dedicated-name-row]').hidden = !dedicated.account_name;
      panel.querySelector('[data-funding-dedicated-name]').textContent = dedicated.account_name || '';
    });

    document.addEventListener('splitrush:funding-suggest', (event) => {
      const kobo = Number(event.detail && event.detail.amount);
      if (!Number.isFinite(kobo) || kobo <= 0) return;
      setAmount(Math.ceil(kobo / 100));
    });

    // ---- Step 2: transfer modal ---------------------------------------------------------------------
    const stopTimers = () => {
      window.clearInterval(pollTimer);
      window.clearInterval(countdownTimer);
      pollTimer = null;
      countdownTimer = null;
    };

    // Shows one of the modal's views: 'setup', 'preparing' or 'account'.
    const showView = (view) => {
      setup.hidden = view !== 'setup';
      preparing.hidden = view !== 'preparing';
      account.hidden = view !== 'account';
      done.hidden = true;
      finish.hidden = true;
      title.textContent = {
        setup: 'Add Your Phone Number',
        preparing: 'Preparing your account',
        account: mode === 'paystack' ? 'Your wallet account' : 'Bank transfer',
        message: 'Your wallet account',
      }[view];
    };

    const showFinished = (message, state, verified) => {
      finished = true;
      setup.hidden = true;
      preparing.hidden = true;
      account.hidden = true;
      done.hidden = !verified;
      finish.hidden = false;
      resume.hidden = true;
      setStatus(message, state);
      setPanelStatus(message, state);
    };

    const updateCountdown = () => {
      const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      const minutes = Math.floor(seconds / 60);
      const remainingSeconds = String(seconds % 60).padStart(2, '0');
      t('[data-funding-countdown]').textContent = seconds ? `${minutes}:${remainingSeconds}` : 'Expired';
      t('[data-funding-timer]').classList.toggle('is-expired', !seconds);
      t('[data-funding-timer-label]').textContent = seconds ? 'Account number expires in' : 'This account number has expired';
      if (!seconds) {
        window.clearInterval(countdownTimer);
        setStatus('This account has expired. Do not send new money to it. If you already sent money, it will still be credited once Flutterwave confirms it.', 'error');
      }
    };

    const checkFunding = async () => {
      if (!activeFundingId) return;
      try {
        const result = await requestJson(`/api/wallet/funding/${encodeURIComponent(activeFundingId)}`);
        if (result.status === 'successful') {
          stopTimers();
          showFinished('Flutterwave verified your deposit. Your wallet balance is updated.', 'success', true);
          document.dispatchEvent(new CustomEvent('splitrush:wallet-funded'));
        } else if (result.status === 'manual_review') {
          stopTimers();
          showFinished('Your transfer was received but needs a manual check before it can be used. Contact support if it is not resolved within one business day.', 'error', false);
        } else if (result.status === 'failed') {
          stopTimers();
          showFinished('This deposit could not be created. Start a new deposit.', 'error', false);
        }
        // pending / expired / cancelled keep polling: a late transfer can still be verified.
      } catch (error) {
        setStatus(error.message, 'error');
      }
    };

    const startPolling = () => {
      window.clearInterval(pollTimer);
      pollTimer = window.setInterval(checkFunding, 5000);
      checkFunding();
    };

    const openTransfer = () => {
      if (host && host.hasAttribute('data-funding-host') && host.dataset.fundingHost === 'replace') closeModal(host);
      openModal(transfer);
    };

    // Which parts of the account view belong to which provider.
    const setAccountLayout = (paystack) => {
      t('[data-funding-timer]').hidden = paystack;
      t('[data-funding-credit-row]').hidden = paystack;
      t('[data-funding-cancel]').hidden = paystack;
      t('[data-funding-amount-row]').hidden = false;          // Paystack: showPaystackAccount decides
      t('[data-funding-amount-label]').textContent = paystack ? 'Send at least' : 'Amount to transfer';
      cancelConfirm.hidden = true;
      actions.hidden = false;
    };

    // ---- Flutterwave: a one-time account for the exact amount ---------------------------------------
    async function startFlutterwave(value) {
      setPanelStatus('Creating a secure transfer account…');
      const result = await requestJson('/api/wallet/funding', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken(),
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({ amount: value * 100 }),
      });
      stopTimers();
      activeFundingId = result.id;
      finished = false;
      expiresAt = new Date(result.expiresAt).getTime();
      setAccountLayout(false);
      t('[data-funding-provider-amount]').textContent = formatMoney(result.providerAmount);
      t('[data-funding-credit-amount]').textContent = formatMoney(result.amount);
      t('[data-funding-bank]').textContent = result.bankName;
      t('[data-funding-account-name-row]').hidden = !result.accountName;
      t('[data-funding-account-name]').textContent = result.accountName || '';
      t('[data-funding-account-number]').textContent = result.accountNumber;
      const instructions = t('[data-funding-instructions]');
      instructions.hidden = !result.instructions;
      instructions.textContent = result.instructions || '';
      t('[data-funding-note]').textContent = 'Transfer the exact amount shown before the account expires. We credit your wallet only after Flutterwave verifies the payment.';
      const expiry = new Date(expiresAt);
      t('[data-funding-expires-at]').textContent = Number.isNaN(expiry.getTime()) ? ''
        : ` Expires at ${expiry.toLocaleString('en-NG', { hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short', year: 'numeric' })}.`;
      showView('account');
      resume.hidden = true;
      setPanelStatus('');
      setStatus('Transfer the exact amount shown. “I’ve sent the money” only starts status checks — your wallet is credited when Flutterwave confirms the transfer.', 'pending');
      updateCountdown();
      countdownTimer = window.setInterval(updateCountdown, 1000);
      startPolling();
      openTransfer();
    }

    // ---- Paystack: the customer's reusable account ----------------------------------------------------
    const fundingIds = (wallet) => new Set(((wallet && wallet.transactions) || [])
      .filter((tx) => tx.type === 'funding').map((tx) => String(tx.id)));

    // Watches the wallet history for a new top-up (credited, or held for review).
    async function checkPaystackDeposit() {
      if (!baseline) return;
      if (Date.now() - watchStarted > DEPOSIT_GIVE_UP_MS) {
        stopTimers();
        setStatus('We haven’t seen your transfer yet. It will still be added once Paystack confirms it, and we’ll notify you. You can close this window.', 'pending');
        return;
      }
      try {
        // Asks the server to look for the transfer at Paystack (it limits how often it really asks),
        // so a top-up shows even if Paystack's notice is late or can't reach us.
        await postJson('/api/wallet/dedicated-account/requery', {}).catch(() => {});
        const wallet = await requestJson('/api/wallet');
        const fresh = ((wallet && wallet.transactions) || [])
          .filter((tx) => tx.type === 'funding' && !baseline.has(String(tx.id)));
        if (!fresh.length) return;
        stopTimers();
        document.dispatchEvent(new CustomEvent('splitrush:wallet-funded'));
        if (fresh.some((tx) => tx.status === 'successful')) {
          showFinished('Paystack confirmed your transfer. Your wallet balance is updated.', 'success', true);
        } else {
          showFinished('We received your transfer, but it needs a quick check before you can use it. Contact support if it is not resolved within one business day.', 'error', false);
        }
      } catch {
        // A failed check is retried on the next tick.
      }
    }

    // The account view: bank, number, name. "Send at least" only when the join modal says how much
    // is missing for a seat. Any amount can be sent at any time; the cap note uses the server's room.
    async function showPaystackAccount(result) {
      stopTimers();
      finished = false;
      activeFundingId = 'paystack';
      setAccountLayout(true);
      t('[data-funding-amount-row]').hidden = !accountHint;
      t('[data-funding-amount-label]').textContent = 'Send at least';
      t('[data-funding-provider-amount]').textContent = accountHint ? formatMoney(accountHint) : '';
      t('[data-funding-bank]').textContent = result.account.bankName;
      t('[data-funding-account-name-row]').hidden = !result.account.accountName;
      t('[data-funding-account-name]').textContent = result.account.accountName || '';
      t('[data-funding-account-number]').textContent = result.account.accountNumber;
      t('[data-funding-instructions]').hidden = true;
      const room = Number(result.room);
      const capNote = room >= MIN * 100
        ? ` Your wallet can hold up to ₦50,000, so up to ${formatMoney(room)} more is added right away; anything above that is held for review.`
        : ' Your wallet is at its ₦50,000 limit, so a transfer now is held for review. Spend some of your balance first.';
      t('[data-funding-note]').textContent = `This account number is yours. Send any amount, any time, from any Nigerian bank app, and your wallet is updated once Paystack confirms the transfer.${capNote}`;
      t('[data-funding-expires-at]').textContent = '';
      showView('account');
      resume.hidden = true;
      setPanelStatus('');
      setStatus('');
      try {
        baseline = fundingIds(await requestJson('/api/wallet'));
      } catch {
        baseline = null;          // without a baseline we can't tell a new top-up apart; the balance still updates
      }
      watchStarted = Date.now();
      window.clearInterval(pollTimer);
      if (baseline) pollTimer = window.setInterval(checkPaystackDeposit, DEPOSIT_POLL_MS);
      openTransfer();
    }

    // The phone field shows only when the profile has no number; otherwise Continue just confirms the
    // consent line and sends the request.
    function showSetup(accountState) {
      const phoneField = t('[data-funding-setup-phone]');
      phoneField.hidden = !accountState.needsPhone;
      showView('setup');
      if (!accountState.needsPhone) {
        title.textContent = 'Create your wallet account';
        t('[data-funding-setup-lead]').textContent = 'SplitRush will ask Paystack to create your personal wallet account. You can reuse it for every top-up.';
      }
      setStatus(accountState.status === 'failed'
        ? 'We couldn’t create your wallet account last time. Try again.'
        : '', accountState.status === 'failed' ? 'error' : undefined);
      openTransfer();
    }

    async function waitForAccount() {
      showView('preparing');
      setStatus('');
      openTransfer();
      const started = Date.now();
      window.clearInterval(pollTimer);
      pollTimer = window.setInterval(async () => {
        try {
          const state = await requestJson('/api/wallet/dedicated-account');
          if (state.status === 'active') {
            window.clearInterval(pollTimer);
            await openPaystack(accountHint);
          } else if (state.status === 'failed' || state.status === 'needs_setup') {
            window.clearInterval(pollTimer);
            showSetup(state);
          } else if (Date.now() - started > PREPARE_GIVE_UP_MS) {
            window.clearInterval(pollTimer);
            setStatus('Paystack is still creating your account. We’ll notify you when it’s ready; you can close this window.', 'pending');
          }
        } catch {
          // Retried on the next tick.
        }
      }, PREPARE_POLL_MS);
    }

    // Routes the user to setup, the wait, or straight to the account, from the server's state.
    async function handleAccountState(state) {
      if (state.status === 'active') return openPaystack(accountHint);
      if (state.status === 'pending') return waitForAccount();
      if (state.needsPhone || state.needsTerms || state.status === 'failed') return showSetup(state);
      // Nothing to ask (e.g. an older account that just needs the request sent): send it now.
      const next = await postJson('/api/wallet/dedicated-account', {});
      return handleAccountState(next.status === 'not_started' ? { ...next, status: 'pending' } : next);
    }

    // Add money / Fund wallet in Paystack mode: straight to the account (or its setup). Errors are
    // shown in the modal itself, since there is no amount panel on screen.
    async function openPaystack(hintKobo) {
      accountHint = Number(hintKobo) > 0 ? Number(hintKobo) : null;
      try {
        const result = await postJson('/api/wallet/dedicated-account/intent', {});
        await showPaystackAccount(result);
      } catch (error) {
        try {
          if (error.code !== 'ACCOUNT_NOT_READY') throw error;
          await handleAccountState(error.details || {});
        } catch (shown) {
          showView('message');
          setStatus(shown.message || 'Your wallet account could not be loaded. Try again.', 'error');
          openTransfer();
        }
      }
    }

    // Home's Add money and the join modal's Fund wallet open the account for THEIR panel only.
    document.addEventListener('splitrush:fund-open', (event) => {
      const detail = event.detail || {};
      if (detail.host !== host) return;
      openPaystack(detail.amount);
    });

    setupForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      // Continue sits under the consent line, so it is the agreement (recorded only if still needed).
      const payload = { termsAccepted: true };
      const phoneField = t('[data-funding-setup-phone]');
      if (!phoneField.hidden) {
        const input = phoneField.querySelector('input');
        const digits = normalizePhone(input.value);
        if (!/^[1-9][0-9]{9}$/.test(digits)) {
          input.setAttribute('aria-invalid', 'true');
          setStatus('Enter a valid Nigerian phone number.', 'error');
          input.focus();
          return;
        }
        payload.phone = input.value.trim();     // the server checks and normalises it
      }
      const button = t('[data-funding-setup-submit]');
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      setStatus('Creating your wallet account…');
      try {
        const state = await postJson('/api/wallet/dedicated-account', payload);
        await handleAccountState(state.status === 'not_started' ? { ...state, status: 'pending' } : state);
      } catch (error) {
        const phoneProblem = ['PHONE_REQUIRED', 'PHONE_IN_USE', 'VALIDATION'].includes(error.code);
        if (phoneProblem && !phoneField.hidden) {
          const input = phoneField.querySelector('input');
          input.setAttribute('aria-invalid', 'true');
          input.focus();
        }
        const message = error.code === 'VALIDATION' ? 'Enter a valid Nigerian phone number.' : error.message;
        setStatus(message || 'Your wallet account could not be created. Try again.', 'error');
      } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
    });
    const setupPhone = t('[data-funding-setup-phone] input');
    setupPhone.addEventListener('input', () => {
      setupPhone.removeAttribute('aria-invalid');
      if (t('[data-funding-setup]').hidden) return;
      setStatus('');
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const value = Number(amount.value);
      if (atLimit) {
        setPanelStatus('Your wallet is at its ₦50,000 limit.', 'error');
        return;
      }
      if (!Number.isInteger(value) || value < MIN || value > max) {
        setPanelStatus(`Enter a whole-Naira amount from ₦1,000 to ${naira(max)}.`, 'error');
        return;
      }
      submit.disabled = true;
      try {
        if (mode === 'paystack') await openPaystack(null);   // not normally reachable: Paystack mode skips this form
        else await startFlutterwave(value);
      } catch (error) {
        setPanelStatus(error.message, 'error');
      } finally {
        submit.disabled = atLimit;
      }
    });

    // Closing the transfer modal (X, Escape, backdrop, Done) never cancels anything: checks go on,
    // and the amount panel offers to reopen the details while it is still waiting.
    transfer.addEventListener('close', () => {
      const waiting = Boolean(activeFundingId) && !finished && !account.hidden;
      resume.hidden = !waiting;
      if (waiting) {
        setPanelStatus(mode === 'paystack'
          ? 'We keep checking for your transfer. Your wallet is updated once Paystack confirms it.'
          : 'Your transfer account is still open. We keep checking for your payment.', 'pending');
      }
    });
    transfer.querySelectorAll('[data-funding-close]').forEach((button) => button.addEventListener('click', () => closeModal(transfer)));
    transfer.addEventListener('click', (event) => { if (event.target === transfer) closeModal(transfer); });
    resume.addEventListener('click', openTransfer);

    t('[data-funding-sent]').addEventListener('click', async () => {
      if (mode === 'paystack') {
        setStatus('Waiting for Paystack to confirm your transfer. This usually takes a few minutes; you can keep this window open.', 'pending');
        watchStarted = Date.now();
        if (baseline && !pollTimer) pollTimer = window.setInterval(checkPaystackDeposit, DEPOSIT_POLL_MS);
        checkPaystackDeposit();          // looks for the transfer at Paystack, then refreshes the wallet
        return;
      }
      setStatus('Waiting for Flutterwave to confirm your transfer. This can take a few minutes; you can keep this window open.', 'pending');
      startPolling();
    });
    t('[data-funding-copy]').addEventListener('click', (event) => {
      copyText(event.currentTarget, t('[data-funding-account-number]').textContent);
    });
    t('[data-funding-copy-amount]').addEventListener('click', (event) => {
      copyText(event.currentTarget, t('[data-funding-provider-amount]').textContent.replace(/[₦,]/g, ''));
    });
    t('[data-funding-copy-bank]').addEventListener('click', (event) => {
      copyText(event.currentTarget, t('[data-funding-bank]').textContent);
    });
    t('[data-funding-copy-name]').addEventListener('click', (event) => {
      copyText(event.currentTarget, t('[data-funding-account-name]').textContent);
    });
    const dedicatedCopy = panel.querySelector('[data-funding-copy-dedicated]');
    if (dedicatedCopy) {
      dedicatedCopy.addEventListener('click', (event) => {
        copyText(event.currentTarget, panel.querySelector('[data-funding-dedicated-number]').textContent);
      });
    }

    t('[data-funding-cancel]').addEventListener('click', () => {
      cancelConfirm.hidden = false;
      actions.hidden = true;
    });
    t('[data-funding-continue]').addEventListener('click', () => {
      cancelConfirm.hidden = true;
      actions.hidden = false;
    });
    t('[data-funding-confirm-cancel]').addEventListener('click', async () => {
      if (!activeFundingId || mode !== 'flutterwave') return;
      try {
        await requestJson(`/api/wallet/funding/${encodeURIComponent(activeFundingId)}/cancel`, {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken() },
        });
        window.clearInterval(countdownTimer);
        cancelConfirm.hidden = true;
        // Polling continues, so a late verified transfer still reports success here.
        showFinished('Deposit cancelled. If a transfer still arrives, it will be credited to your wallet once verified.', 'error', false);
      } catch (error) {
        setStatus(error.message, 'error');
      }
    });
  });
})();

// Wallet funding (dashboard wallet dialog and the join-checkout modal), in two steps:
//   1. the amount panel ([data-wallet-funding-panel]) inside its host;
//   2. "Create bank transfer" -> a separate modal ([data-funding-transfer]) with the dynamic account.
//      If the host dialog has data-funding-host="replace" (Home) it closes first; otherwise (join
//      modal) the transfer modal opens on top so the checkout underneath is kept.
// Events:  listens  splitrush:wallet-loaded   {detail: wallet}       -> shows the dedicated account
//          listens  splitrush:funding-suggest {detail: {amount}}     -> prefills a deposit (kobo)
//          emits    splitrush:wallet-funded                          -> after a VERIFIED deposit
// The server checks every amount and credits the wallet only after Flutterwave verifies the transfer.
(() => {
  const MIN = 1000;
  const MAX = 20000;
  const STEP = 1000;

  const csrfToken = () => document.cookie
    .split('; ')
    .find((cookie) => cookie.startsWith('csrf_token='))
    ?.split('=')[1] || '';

  const formatMoney = (amount) => `₦${(Number(amount) / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  async function requestJson(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: { Accept: 'application/json', ...(options.headers || {}) },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = typeof body.message === 'string' ? body.message : body.message?.error;
      throw new Error(message || body.error || `Request failed (${response.status})`);
    }
    return body;
  }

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

  document.querySelectorAll('[data-wallet-funding-panel]').forEach((panel) => {
    const form = panel.querySelector('[data-funding-form]');
    const amount = form.querySelector('[name="amount"]');
    const submit = form.querySelector('[data-funding-submit]');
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
    const account = t('[data-funding-account]');
    const transferStatus = t('[data-funding-transfer-status]');
    const cancelConfirm = t('[data-funding-cancel-confirm]');
    const done = t('[data-funding-done]');
    const finish = t('[data-funding-finish]');
    const actions = t('[data-funding-actions]');
    let activeFundingId = null;
    let finished = false;
    let pollTimer = null;
    let countdownTimer = null;
    let expiresAt = null;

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
        button.setAttribute('aria-pressed', String(Number(button.dataset.fundingPreset) === value));
      });
      panel.querySelectorAll('[data-funding-step]').forEach((button) => {
        const step = Number(button.dataset.fundingStep);
        button.disabled = step < 0 ? !(value > MIN) : !(value < MAX);
      });
    };
    const setAmount = (naira) => {
      amount.value = String(Math.min(MAX, Math.max(MIN, Math.round(naira))));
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

    document.addEventListener('splitrush:wallet-loaded', (event) => {
      const block = panel.querySelector('[data-funding-dedicated]');
      if (!block) return;
      const wallet = event.detail || {};
      const dedicated = wallet.virtualAccount && wallet.virtualAccount.status === 'active' ? wallet.virtualAccount : null;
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

    const showFinished = (message, state, verified) => {
      finished = true;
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

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const naira = Number(amount.value);
      if (!Number.isInteger(naira) || naira < MIN || naira > MAX) {
        setPanelStatus('Enter a whole-Naira amount from ₦1,000 to ₦20,000.', 'error');
        return;
      }
      submit.disabled = true;
      setPanelStatus('Creating a secure transfer account…');
      try {
        const result = await requestJson('/api/wallet/funding', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken(),
            'Idempotency-Key': crypto.randomUUID(),
          },
          body: JSON.stringify({ amount: naira * 100 }),
        });
        stopTimers();
        activeFundingId = result.id;
        finished = false;
        expiresAt = new Date(result.expiresAt).getTime();
        t('[data-funding-provider-amount]').textContent = formatMoney(result.providerAmount);
        t('[data-funding-credit-amount]').textContent = formatMoney(result.amount);
        t('[data-funding-bank]').textContent = result.bankName;
        t('[data-funding-account-name-row]').hidden = !result.accountName;
        t('[data-funding-account-name]').textContent = result.accountName || '';
        t('[data-funding-account-number]').textContent = result.accountNumber;
        const instructions = t('[data-funding-instructions]');
        instructions.hidden = !result.instructions;
        instructions.textContent = result.instructions || '';
        const expiry = new Date(expiresAt);
        t('[data-funding-expires-at]').textContent = Number.isNaN(expiry.getTime()) ? ''
          : ` Expires at ${expiry.toLocaleString('en-NG', { hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short', year: 'numeric' })}.`;
        account.hidden = false;
        actions.hidden = false;
        done.hidden = true;
        finish.hidden = true;
        cancelConfirm.hidden = true;
        resume.hidden = true;
        setPanelStatus('');
        setStatus('Transfer the exact amount shown. “I’ve sent the money” only starts status checks — your wallet is credited when Flutterwave confirms the transfer.', 'pending');
        updateCountdown();
        countdownTimer = window.setInterval(updateCountdown, 1000);
        startPolling();
        openTransfer();
      } catch (error) {
        setPanelStatus(error.message, 'error');
      } finally {
        submit.disabled = false;
      }
    });

    // Closing the transfer modal (X, Escape, backdrop, Done) never cancels the deposit: polling goes
    // on, and the amount panel offers to reopen the details while it is still waiting.
    transfer.addEventListener('close', () => {
      const waiting = Boolean(activeFundingId) && !finished;
      resume.hidden = !waiting;
      if (waiting) setPanelStatus('Your transfer account is still open. We keep checking for your payment.', 'pending');
    });
    transfer.querySelectorAll('[data-funding-close]').forEach((button) => button.addEventListener('click', () => closeModal(transfer)));
    transfer.addEventListener('click', (event) => { if (event.target === transfer) closeModal(transfer); });
    resume.addEventListener('click', openTransfer);

    t('[data-funding-sent]').addEventListener('click', () => {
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
      if (!activeFundingId) return;
      try {
        await requestJson(`/api/wallet/funding/${encodeURIComponent(activeFundingId)}/cancel`, {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken() },
        });
        window.clearInterval(countdownTimer);
        cancelConfirm.hidden = true;
        // Keep polling quietly so a late, verified transfer still shows up.
        // (Polling continues, so a late verified transfer still reports success here.)
        showFinished('Deposit cancelled. If a transfer still arrives, it will be credited to your wallet once verified.', 'error', false);
      } catch (error) {
        setStatus(error.message, 'error');
      }
    });
  });
})();

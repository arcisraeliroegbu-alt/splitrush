// Home dashboard. Header (logo, logout) and the offer card live in dashboard-shared.js.
(() => {
  const dashboard = document.querySelector('.dashboard-container');
  if (!dashboard || !document.getElementById('popular') || !window.SplitRushDashboard) return;
  const {
    csrfToken, requestJson, makeText, formatMoney, fillOffers, makeTransactionRow,
  } = window.SplitRushDashboard;

  const userId = dashboard.dataset.userId;
  const popular = document.getElementById('popular');
  const lastSpots = document.getElementById('last-spots');
  const lastSpotsSection = document.getElementById('last-spots-section');
  const offersStatus = document.querySelector('[data-offers-status]');
  const walletBalance = document.querySelector('[data-wallet-balance]');
  const walletPending = document.querySelector('[data-wallet-pending]');
  const walletStatus = document.querySelector('[data-wallet-status]');
  const walletDialog = document.querySelector('[data-wallet-dialog]');
  const walletDialogStatus = document.querySelector('[data-wallet-dialog-status]');
  const walletAccount = document.querySelector('[data-wallet-account]');
  const walletUnavailable = document.querySelector('[data-wallet-unavailable]');
  const walletUnavailableMessage = document.querySelector('[data-wallet-unavailable-message]');
  const verificationBanner = document.querySelector('[data-verification-banner]');
  const resendVerificationButton = document.querySelector('[data-resend-verification]');
  const verificationStatus = document.querySelector('[data-verification-status]');
  const fundButton = document.querySelector('[data-fund-wallet]');
  let offers = [];
  let wallet = null;
  let depositCheckDone = false;

  function setText(element, value) {
    element.textContent = value;
  }

  function renderOffers() {
    const filtered = offers.filter((offer) => {
      return offer.owner_id !== userId && Number(offer.available_seats) > 0;
    });
    fillOffers(popular, filtered.slice(0, 6), 'No offers are available right now.');
    const last = filtered.filter((offer) => Number(offer.available_seats) === 1);
    lastSpotsSection.hidden = last.length === 0;
    fillOffers(lastSpots, last, 'No last-seat offers are available.');
    offersStatus.textContent = offers.length ? '' : 'There are no active offers to show.';
  }

  function showWalletAccount(account) {
    walletAccount.hidden = false;
    walletUnavailable.hidden = true;
    setText(document.querySelector('[data-account-bank]'), account.bank_name || 'Bank transfer');
    setText(document.querySelector('[data-account-name]'), account.account_name || '—');
    setText(document.querySelector('[data-account-number]'), account.account_number || 'Unavailable');
  }

  // ---- Wallet card: balance (with smaller kobo digits) and the hide-balance eye ----------------
  const balanceToggle = document.querySelector('[data-balance-toggle]');
  const HIDE_BALANCE_KEY = 'splitrush:hide-balance';
  let balanceHidden = false;
  try { balanceHidden = window.localStorage.getItem(HIDE_BALANCE_KEY) === '1'; } catch { /* storage unavailable */ }

  function renderBalance() {
    balanceToggle.setAttribute('aria-pressed', String(balanceHidden));
    balanceToggle.setAttribute('aria-label', balanceHidden ? 'Show balance' : 'Hide balance');
    if (!wallet) return;                       // still loading: keep "Loading…"
    walletBalance.replaceChildren();
    if (balanceHidden) {
      walletBalance.textContent = '₦••••••';
      walletBalance.setAttribute('aria-label', 'Balance hidden');
    } else {
      const value = Math.max(0, Number(wallet.availableBalance) || 0);
      const whole = Math.floor(value / 100).toLocaleString('en-NG');
      const kobo = String(value % 100).padStart(2, '0');
      walletBalance.append(`₦${whole}`, makeText('span', 'dashboard-wallet__kobo', `.${kobo}`));
      walletBalance.setAttribute('aria-label', formatMoney(value, wallet.currency));
    }
  }
  renderBalance();
  balanceToggle.addEventListener('click', () => {
    balanceHidden = !balanceHidden;
    try { window.localStorage.setItem(HIDE_BALANCE_KEY, balanceHidden ? '1' : '0'); } catch { /* storage unavailable */ }
    renderBalance();
  });

  function renderWalletSummary() {
    const parts = [];
    if (wallet.settlingBalance > 0) parts.push(`Settling: ${formatMoney(wallet.settlingBalance, wallet.currency)}`);
    if (wallet.pendingFundingBalance > 0) parts.push(`Awaiting transfer: ${formatMoney(wallet.pendingFundingBalance, wallet.currency)}`);
    if (wallet.reviewHoldBalance > 0) parts.push(`Held for review: ${formatMoney(wallet.reviewHoldBalance, wallet.currency)}`);
    if (wallet.earningsBalance > 0) parts.push(`Earnings balance: ${formatMoney(wallet.earningsBalance, wallet.currency)}`);
    if (wallet.pendingBalance > 0) parts.push(`Earnings pending: ${formatMoney(wallet.pendingBalance, wallet.currency)}`);
    setText(walletPending, parts.join(' · '));
    renderBalance();
    renderTransactions();
  }

  // ---- Recent Transactions (wallet_transactions from GET /api/wallet) --------------------------
  // The full history is on /home/transactions (the section's "View all" link).
  const txList = document.querySelector('[data-wallet-history]');
  const TX_PREVIEW = 5;

  function renderTransactions() {
    if (!txList) return;
    const all = (wallet && wallet.transactions) || [];
    if (!all.length) {
      txList.replaceChildren(makeText('li', 'dashboard-empty', 'No transactions yet. Fund your wallet to get started.'));
      return;
    }
    txList.replaceChildren(...all.slice(0, TX_PREVIEW).map((tx) => makeTransactionRow(tx)));
  }

  function showWalletUnavailable(message) {
    walletAccount.hidden = true;
    walletUnavailable.hidden = false;
    setText(walletUnavailableMessage, message || 'A transfer account has not been set up for your wallet yet.');
  }

  function setOffersError(message) {
    fillOffers(popular, [], message);
    lastSpotsSection.hidden = true;
    offersStatus.textContent = message;
  }

  async function loadDashboard() {
    const outcomes = await Promise.allSettled([
      requestJson('/api/subscriptions'),
      requestJson('/api/wallet'),
    ]);

    const [offersResult, walletResult] = outcomes;
    if (offersResult.status === 'fulfilled' && Array.isArray(offersResult.value)) {
      offers = offersResult.value;
      renderOffers();
    } else {
      setOffersError(offersResult.status === 'rejected' ? offersResult.reason.message : 'Offer data could not be loaded.');
    }

    if (walletResult.status === 'fulfilled' && walletResult.value) {
      wallet = walletResult.value;
      renderWalletSummary();
      fundButton.disabled = false;
      // The funding panel takes the provider and limits from this (wallet-funding.js).
      document.dispatchEvent(new CustomEvent('splitrush:wallet-loaded', { detail: wallet }));
      if (wallet.fundingProvider === 'paystack' && !depositCheckDone) {
        // Money can arrive any time: look for transfers made while the user was away (once per load;
        // the server limits how often it asks Paystack). Reload only if something new was recorded.
        depositCheckDone = true;
        requestJson('/api/wallet/dedicated-account/check', { method: 'POST', headers: { 'X-CSRF-Token': csrfToken() } })
          .then((result) => { if (result && result.recorded > 0) loadDashboard(); })
          .catch(() => {});
      }
    } else {
      setText(walletBalance, 'Unavailable');
      walletStatus.textContent = walletResult.status === 'rejected' ? walletResult.reason.message : 'Wallet data could not be loaded.';
      if (txList) txList.replaceChildren(makeText('li', 'dashboard-empty', 'Transactions could not be loaded. Refresh to try again.'));
    }

  }

  fundButton.addEventListener('click', () => {
    walletDialogStatus.textContent = '';
    if (wallet.fundingProvider === 'paystack') {
      // No amount step: the customer's own account opens straight away (wallet-funding.js).
      document.dispatchEvent(new CustomEvent('splitrush:fund-open', { detail: { host: walletDialog } }));
      return;
    }
    document.querySelector('[data-wallet-funding-panel]').hidden = false;
    if (wallet.virtualAccount && wallet.virtualAccount.status === 'active') {
      showWalletAccount(wallet.virtualAccount);
    } else if (wallet.dedicatedAccountsEnabled) {
      showWalletUnavailable('You do not have a dedicated account yet. You can request one, or create a one-time transfer account above.');
    } else {
      walletAccount.hidden = true;
      walletUnavailable.hidden = true;
    }
    walletDialog.showModal();
  });
  document.querySelector('[data-provision-wallet-account]').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    walletDialogStatus.textContent = 'Setting up your dedicated account…';
    try {
      const account = await requestJson('/api/wallet/virtual-account', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken() },
      });
      if (account.status !== 'active') throw new Error('Flutterwave did not activate the dedicated account.');
      wallet.virtualAccount = account;
      showWalletAccount(account);
      walletDialogStatus.textContent = 'Dedicated account is ready.';
    } catch (error) {
      walletDialogStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  document.addEventListener('splitrush:wallet-funded', loadDashboard);
  document.addEventListener('splitrush:joined', loadDashboard);   // new membership + lower balance
  document.querySelector('[data-close-wallet]').addEventListener('click', () => walletDialog.close());
  walletDialog.addEventListener('click', (event) => {
    if (event.target === walletDialog) walletDialog.close();
  });

  if (resendVerificationButton) {
    resendVerificationButton.addEventListener('click', async () => {
      resendVerificationButton.disabled = true;
      verificationStatus.textContent = 'Sending verification email…';
      try {
        const response = await requestJson('/api/auth/resend-verification', {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken() },
        });
        verificationStatus.textContent = response.message;
        if (response.alreadyVerified) verificationBanner.remove();
        resendVerificationButton.disabled = response.emailVerificationSent !== false;
      } catch (error) {
        verificationStatus.textContent = error.message;
        resendVerificationButton.disabled = false;
      }
    });
  }
  const dismissVerificationButton = document.querySelector('[data-dismiss-verification]');
  if (dismissVerificationButton) {
    dismissVerificationButton.addEventListener('click', () => verificationBanner.remove());
  }

  loadDashboard();
})();

// Withdraw dialog (Earnings and Transactions pages). The server enforces every rule (minimum,
// verified payout account past its 72h hold, no withdrawal while money is owed, balance); this only
// collects input. The payout account is added or changed only in Settings.
// Each withdrawal comes from one balance (Spending or Earnings); the server debits only that one.
// Fires `splitrush:withdrawal-requested` so the page can refresh.
(() => {
  const dialog = document.querySelector('[data-withdraw-dialog]');
  if (!dialog || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken } = window.SplitRushDashboard;
  const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;
  const form = dialog.querySelector('[data-withdraw-form]');
  const accountIdInput = dialog.querySelector('[data-withdraw-account-id]');
  const accountText = dialog.querySelector('[data-withdraw-account]');
  const accountHint = dialog.querySelector('[data-withdraw-account-hint]');
  const accountLink = dialog.querySelector('[data-withdraw-account-link]');
  const min = Number(dialog.dataset.minWithdrawal) || 0;
  const payoutsOn = dialog.dataset.payoutsEnabled === 'true';
  const sourceSelect = dialog.querySelector('[data-withdraw-source]');
  let accounts = [];
  let balances = { spending: null, earnings: null };

  function renderBalances() {
    [...sourceSelect.options].forEach((option) => {
      const amount = balances[option.value];
      const name = option.value === 'earnings' ? 'Earnings balance' : 'Spending balance';
      option.textContent = amount === null ? name : `${name} · ${naira(amount)}`;
    });
    const chosen = balances[sourceSelect.value];
    dialog.querySelector('[data-withdraw-balance]').textContent = chosen === null
      ? 'Loading your balance…' : `Available to withdraw from this balance: ${naira(chosen)}`;
  }
  sourceSelect.addEventListener('change', renderBalances);

  const open = () => (typeof dialog.showModal === 'function' ? dialog.showModal() : dialog.setAttribute('open', ''));
  const close = () => (typeof dialog.close === 'function' ? dialog.close() : dialog.removeAttribute('open'));
  dialog.querySelectorAll('[data-dialog-cancel]').forEach((b) => b.addEventListener('click', close));

  dialog.querySelector('[data-withdraw-rules]').textContent = [
    min ? `Minimum ${naira(min)}.` : '',
    'SplitRush reviews every withdrawal and pays the transfer fee.',
    payoutsOn ? '' : 'Bank transfers are not switched on yet: approved withdrawals are sent as soon as they are.',
  ].filter(Boolean).join(' ');

  // The one active payout account (masked), its review status and hold.
  function renderAccounts() {
    const a = accounts[0];
    accountIdInput.value = a ? a.id : '';
    if (!a) {
      accountText.textContent = 'No payout account yet.';
      accountHint.textContent = 'Add the bank account you want to withdraw to in Settings.';
      accountLink.textContent = 'Add in Settings';
      return;
    }
    accountText.textContent = `${a.bankName} ${a.maskedNumber} · ${a.accountName}`;
    accountLink.textContent = 'Change in Settings';
    if (a.status === 'pending_review') accountHint.textContent = "Waiting for review by SplitRush. You can withdraw once it's approved.";
    else if (a.status === 'rejected') accountHint.textContent = "This account wasn't approved. Add a different one in Settings.";
    else if (a.onHold) accountHint.textContent = `Withdrawals to this account are available from ${a.availableFromText}.`;
    else accountHint.textContent = '';
  }

  async function load() {
    form.querySelector('[data-withdraw-error]').textContent = '';
    try {
      const [wallet, list] = await Promise.all([requestJson('/api/wallet'), requestJson('/api/wallet/withdrawal-accounts')]);
      balances = { spending: Number(wallet.availableBalance) || 0, earnings: Number(wallet.earningsBalance) || 0 };
      renderBalances();
      accounts = list;
      renderAccounts();
    } catch (error) {
      form.querySelector('[data-withdraw-error]').textContent = error.message;
    }
  }

  document.addEventListener('click', (event) => {
    if (!event.target.closest('[data-withdraw-open]')) return;
    const trigger = event.target.closest('[data-withdraw-open]');
    form.reset();
    sourceSelect.value = trigger.dataset.withdrawSource || dialog.dataset.defaultSource || 'spending';
    balances = { spending: null, earnings: null };
    renderBalances();
    open();
    load();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = form.querySelector('[data-withdraw-error]');
    const amount = Number(form.amount.value);
    if (!accountIdInput.value) { err.textContent = 'Add a payout account in Settings first.'; return; }
    if (!Number.isInteger(amount) || amount <= 0) { err.textContent = 'Enter a whole naira amount.'; return; }
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    err.textContent = '';
    try {
      await requestJson('/api/wallet/withdrawals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken(), 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ accountId: accountIdInput.value, amount: amount * 100, source: sourceSelect.value }),
      });
      close();
      document.dispatchEvent(new CustomEvent('splitrush:withdrawal-requested'));
    } catch (error) { err.textContent = error.message; } finally { submit.disabled = false; }
  });
})();

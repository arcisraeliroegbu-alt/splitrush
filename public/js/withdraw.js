// Withdraw dialog (Earnings and Transactions pages). The server enforces every rule (minimum,
// 72h after adding an account, no withdrawal while money is owed, balance); this only collects input.
// Each withdrawal comes from one balance (Spending or Earnings); the server debits only that one.
// Fires `splitrush:withdrawal-requested` so the page can refresh.
(() => {
  const dialog = document.querySelector('[data-withdraw-dialog]');
  if (!dialog || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, shortDateTime } = window.SplitRushDashboard;
  const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;
  const form = dialog.querySelector('[data-withdraw-form]');
  const accountForm = dialog.querySelector('[data-account-form]');
  const accountSelect = dialog.querySelector('[data-withdraw-accounts]');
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

  function renderAccounts() {
    accountSelect.replaceChildren();
    if (!accounts.length) {
      accountSelect.append(new Option('No bank account yet', ''));
      dialog.querySelector('[data-withdraw-account-hint]').textContent = 'Add a bank account to withdraw.';
      return;
    }
    accounts.forEach((a) => accountSelect.append(new Option(`${a.bank_name} ••••${a.account_last4} · ${a.account_name}`, a.id)));
    const sync = () => {
      const a = accounts.find((x) => x.id === accountSelect.value);
      const usable = a && new Date(a.usable_from) <= new Date();
      dialog.querySelector('[data-withdraw-account-hint]').textContent = a && !usable ? `Usable from ${shortDateTime(a.usable_from)} (72 hours after it was added).` : '';
    };
    accountSelect.onchange = sync;
    sync();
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
    form.hidden = false;
    accountForm.hidden = true;
    form.reset();
    sourceSelect.value = trigger.dataset.withdrawSource || dialog.dataset.defaultSource || 'spending';
    balances = { spending: null, earnings: null };
    renderBalances();
    open();
    load();
  });

  dialog.querySelector('[data-withdraw-add-toggle]').addEventListener('click', async () => {
    form.hidden = true;
    accountForm.hidden = false;
    accountForm.reset();
    const select = accountForm.querySelector('[data-bank-select]');
    try {
      const banks = await requestJson('/api/wallet/banks');
      select.replaceChildren(new Option('Choose your bank', ''), ...banks.map((b) => new Option(b.name, b.code)));
    } catch (error) {
      accountForm.querySelector('[data-account-error]').textContent = error.message;
    }
  });
  dialog.querySelector('[data-account-cancel]').addEventListener('click', () => { accountForm.hidden = true; form.hidden = false; });

  accountForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = accountForm.querySelector('[data-account-error]');
    const select = accountForm.querySelector('[data-bank-select]');
    const accountNumber = accountForm.accountNumber.value.trim();
    if (!select.value) { err.textContent = 'Choose your bank.'; return; }
    if (!/^\d{10}$/.test(accountNumber)) { err.textContent = 'Enter your 10-digit account number.'; return; }
    const submit = accountForm.querySelector('[type="submit"]');
    submit.disabled = true;
    err.textContent = '';
    try {
      await requestJson('/api/wallet/withdrawal-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
        body: JSON.stringify({ bankCode: select.value, bankName: select.options[select.selectedIndex].text, accountNumber }),
      });
      accountForm.hidden = true;
      form.hidden = false;
      await load();
    } catch (error) { err.textContent = error.message; } finally { submit.disabled = false; }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = form.querySelector('[data-withdraw-error]');
    const amount = Number(form.amount.value);
    if (!form.accountId.value) { err.textContent = 'Choose a bank account.'; return; }
    if (!Number.isInteger(amount) || amount <= 0) { err.textContent = 'Enter a whole naira amount.'; return; }
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    err.textContent = '';
    try {
      await requestJson('/api/wallet/withdrawals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken(), 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ accountId: form.accountId.value, amount: amount * 100, source: sourceSelect.value }),
      });
      close();
      document.dispatchEvent(new CustomEvent('splitrush:withdrawal-requested'));
    } catch (error) { err.textContent = error.message; } finally { submit.disabled = false; }
  });
})();

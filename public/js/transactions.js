// Transactions page: the wallet history from the existing GET /api/wallet (the server returns the
// latest 100 wallet_transactions rows), grouped by month, filterable by credit / debit.
// Rows come from SplitRushDashboard.makeTransactionRow (dashboard-shared.js), the same as on Home.
(() => {
  const page = document.querySelector('[data-transactions]');
  if (!page || !window.SplitRushDashboard) return;
  const { requestJson, makeText, makeTransactionRow, isDebit } = window.SplitRushDashboard;

  const status = page.querySelector('[data-tx-status]');
  const history = page.querySelector('[data-tx-history]');
  const filters = page.querySelector('[data-tx-filters]');
  const note = page.querySelector('[data-tx-note]');
  const SERVER_LIMIT = 100;   // matches LIMIT in walletService.getWallet
  let transactions = [];
  let filter = 'all';

  const monthLabel = (value) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'Earlier' : date.toLocaleDateString('en-NG', { month: 'long', year: 'numeric' });
  };

  function emptyState(message, withAction) {
    const box = makeText('div', 'dashboard-empty', '');
    box.append(makeText('p', '', message));
    if (withAction) {
      const link = makeText('a', 'button', 'Go to wallet');
      link.href = '/home';
      box.append(link);
    }
    return box;
  }

  function render() {
    const shown = transactions.filter((tx) => filter === 'all' || (filter === 'debit') === isDebit(tx));
    if (!transactions.length) {
      history.replaceChildren(emptyState('No transactions yet. Fund your wallet to get started.', true));
      return;
    }
    if (!shown.length) {
      history.replaceChildren(emptyState(`No ${filter === 'debit' ? 'debits' : 'credits'} yet.`, false));
      return;
    }
    const groups = new Map();
    shown.forEach((tx) => {
      const label = monthLabel(tx.created_at);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(tx);
    });
    history.replaceChildren(...[...groups].map(([label, rows]) => {
      const group = document.createElement('section');
      group.className = 'tx-group';
      group.append(makeText('h2', 'tx-group__title', label));
      const list = document.createElement('ul');
      list.className = 'dashboard-tx';
      list.append(...rows.map((tx) => makeTransactionRow(tx, { detailed: true })));
      group.append(list);
      return group;
    }));
  }

  filters.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-tx-filter]');
    if (!chip) return;
    filter = chip.dataset.txFilter;
    filters.querySelectorAll('[data-tx-filter]').forEach((button) => {
      button.setAttribute('aria-selected', String(button === chip));
    });
    render();
  });

  async function load() {
    status.textContent = 'Loading your transactions…';
    history.replaceChildren(makeText('p', 'dashboard-empty', 'Loading your transactions…'));
    try {
      const wallet = await requestJson('/api/wallet');
      transactions = Array.isArray(wallet && wallet.transactions) ? wallet.transactions : [];
      status.textContent = '';
      filters.hidden = !transactions.length;
      note.hidden = transactions.length < SERVER_LIMIT;
      note.textContent = `Showing your latest ${SERVER_LIMIT} transactions.`;
      render();
    } catch (error) {
      status.textContent = '';
      filters.hidden = true;
      history.replaceChildren(makeText('p', 'dashboard-empty', `Could not load your transactions. ${error.message}`));
      const retry = makeText('button', 'button button--secondary subs-retry', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', load, { once: true });
      history.append(retry);
    }
  }

  document.addEventListener('splitrush:withdrawal-requested', () => { status.textContent = 'Withdrawal requested. SplitRush will review it.'; load(); });
  load();
})();

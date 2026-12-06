// My withdrawals (/home/withdrawals): every withdrawal from GET /api/wallet/withdrawals, newest first.
// Status is text and colour; the bank reference shows once a withdrawal is paid; a rejected one shows why.
(() => {
  const root = document.querySelector('[data-withdrawals-page]');
  if (!root || !window.SplitRushDashboard) return;
  const { requestJson, makeText, shortDate } = window.SplitRushDashboard;
  const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const BADGE = { requested: ['Requested', 'pending'], completed: ['Completed', 'active'], rejected: ['Rejected', 'cancelled'], failed: ['Failed', 'cancelled'] };
  const MEANING = {
    requested: 'Waiting to be paid.',
    completed: 'Paid to your bank.',
    rejected: 'Not paid. The money is back in your balance.',
    failed: 'The bank returned the payment. The money is back in your balance.',
  };
  const status = root.querySelector('[data-wd-status]');
  const list = root.querySelector('[data-wd-list]');

  (async () => {
    try {
      const rows = await requestJson('/api/wallet/withdrawals');
      status.textContent = rows.length ? '' : 'No withdrawals yet.';
      list.replaceChildren(...rows.map((w) => {
        const [label, tone] = BADGE[w.displayStatus] || [w.displayStatus, ''];
        const li = document.createElement('li');
        li.className = 'wallet-withdrawal wallet-withdrawal--full';
        const info = document.createElement('div');
        info.className = 'wallet-withdrawal__info';
        const notes = [MEANING[w.displayStatus] || '', `From your ${w.source === 'spending' ? 'Spending' : 'Earnings'} balance.`];
        if (w.rejectReason) notes.push(`Reason: ${w.rejectReason}.`);
        if (w.bankReference) notes.push(`Bank reference: ${w.bankReference}`);
        info.append(makeText('span', 'wallet-withdrawal__bank', w.destination), makeText('span', 'wallet-withdrawal__note', notes.filter(Boolean).join(' ')));
        li.append(makeText('span', 'wallet-withdrawal__date', shortDate(w.createdAt)), info,
          makeText('span', `dashboard-tag dashboard-tag--${tone}`, label), makeText('span', 'wallet-withdrawal__amount', `−${naira(w.amountKobo)}`));
        return li;
      }));
    } catch (error) {
      status.textContent = `Could not load your withdrawals. ${error.message}`;
    }
  })();
})();

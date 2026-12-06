// Sharer wallet (/home/earnings; design/WITHDRAWALS.md v2.0 §4). Figures come from the server:
//   GET /api/wallet/withdraw/status   balances (Available, Pending, Frozen), the bank account, and whether
//                                     Withdraw is possible (with the reason when it isn't)
//   GET /api/owner/earnings           deductions, upcoming/released earnings and anything owed
//   GET /api/wallet/withdrawals       recent withdrawals
// Naira only, always ₦0.00. The Withdraw button is disabled with the server's reason underneath.
(() => {
  const root = document.querySelector('[data-earnings]');
  if (!root || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, makeText, shortDate } = window.SplitRushDashboard;
  const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const $ = (s) => root.querySelector(s);
  const status = $('[data-earnings-status]');
  const BADGE = { requested: ['Requested', 'pending'], completed: ['Completed', 'active'], rejected: ['Rejected', 'cancelled'], failed: ['Failed', 'cancelled'] };
  const tag = (label, tone) => makeText('span', `dashboard-tag${tone ? ` dashboard-tag--${tone}` : ''}`, label);
  const row = (title, sub, amount, tagEl) => {
    const li = document.createElement('li');
    li.className = 'earn-row';
    const info = document.createElement('div');
    info.className = 'earn-row__info';
    info.append(makeText('strong', '', title), makeText('span', '', sub));
    if (tagEl) info.append(tagEl);
    li.append(info, makeText('span', 'earn-row__amount', amount));
    return li;
  };
  const empty = (text) => makeText('li', 'dashboard-empty', text);

  // ---- Balance card, tiles, withdrawal method ----------------------------------------------------------
  function bankIcon(muted) {
    const span = document.createElement('span');
    span.className = `wallet-bank${muted ? ' wallet-bank--muted' : ''}`;
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = '<svg viewBox="0 0 24 24" focusable="false"><path d="M3 10 12 4l9 6"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8"/><path d="M3 20h18"/></svg>';
    return span;
  }
  function methodRow(icon, lines) {
    const div = document.createElement('div');
    div.className = 'wallet-method';
    const text = document.createElement('div');
    lines.forEach(([cls, value]) => text.append(makeText('p', cls, value)));
    div.append(icon, text);
    return div;
  }
  async function loadStatus() {
    try {
      const s = await requestJson('/api/wallet/withdraw/status');
      $('[data-earn-available]').textContent = naira(s.availableBalanceKobo);
      $('[data-earn-pending-line]').textContent = `+ ${naira(s.pendingEarningsKobo)} pending`;
      $('[data-earn-tile="pending"]').textContent = naira(s.pendingEarningsKobo);
      $('[data-earn-tile="frozen"]').textContent = naira(s.frozenKobo);
      $('[data-earn-tile="available"]').textContent = naira(s.availableBalanceKobo);
      const button = root.querySelector('[data-withdraw-open]');
      button.disabled = !s.canWithdraw;
      $('[data-earn-withdraw-reason]').textContent = s.canWithdraw
        ? `Withdrawals are paid ${s.payoutTimeText}. No fee.` : s.blockReasonText;
      $('[data-earn-name-notice]').hidden = Boolean(s.payoutAccount);

      const method = $('[data-earn-method]');
      const action = $('[data-earn-method-action]');
      const parts = [];
      const a = s.payoutAccount;
      if (a) {
        const since = new Date(a.usableFrom) > new Date() ? `Usable from ${a.usableFromText}` : `Active since ${shortDate(a.since)}`;
        parts.push(methodRow(bankIcon(a.status !== 'verified'), [
          ['wallet-method__title', `${a.bankName} account ending in ${a.last4}`], ['', a.accountName],
          ['wallet-method__sub', a.status === 'verified' ? since : 'Under review'],
        ]));
      }
      if (s.payoutChange) {
        parts.push(methodRow(bankIcon(true), [
          ['wallet-method__title', `${s.payoutChange.bankName} ${s.payoutChange.maskedNumber}`], ['', s.payoutChange.accountName],
          ['wallet-method__sub', s.payoutChange.status === 'verified' ? `Usable from ${s.payoutChange.usableFromText}` : 'Under review'],
        ]));
      }
      if (!a && s.rejectedAccount) {
        parts.push(makeText('p', 'settings-note settings-note--bad', `Not approved: ${s.rejectedAccount.bankName} ${s.rejectedAccount.maskedNumber}${s.rejectedAccount.reason ? ` (${s.rejectedAccount.reason})` : ''}.`));
      }
      if (!parts.length) parts.push(makeText('p', 'wallet-method__empty', "You haven't set up any withdrawal methods yet."));
      method.replaceChildren(...parts);
      action.hidden = s.blockReason === 'admin';
      action.textContent = a ? 'Change' : 'Add a method';
    } catch (error) {
      status.textContent = `Could not load your balance. ${error.message}`;
      $('[data-earn-withdraw-reason]').textContent = '';
    }
  }

  // ---- Earnings lists and deductions -------------------------------------------------------------------
  async function loadEarnings() {
    try {
      const data = await requestJson('/api/owner/earnings');
      const s = data.summary;
      $('[data-earn-tile="deducted"]').textContent = naira(s.deducted);
      const owed = $('[data-earn-owed]');
      owed.hidden = !s.owed;
      if (s.owed) {
        const pay = makeText('button', 'button share-btn-sm', `Pay ${naira(Math.min(s.owed, s.available))} from balance`);
        pay.type = 'button';
        pay.disabled = s.available <= 0;
        pay.addEventListener('click', async () => {
          pay.disabled = true;
          try {
            const r = await requestJson('/api/owner/debts/pay', { method: 'POST', headers: { 'X-CSRF-Token': csrfToken(), 'Idempotency-Key': crypto.randomUUID() } });
            status.textContent = `${naira(r.paid)} paid. ${r.remaining > 0 ? `${naira(r.remaining)} still owed.` : 'Nothing left to pay.'}`;
            await Promise.all([loadEarnings(), loadStatus()]);
          } catch (error) { status.textContent = error.message; pay.disabled = false; }
        });
        owed.replaceChildren(
          makeText('p', '', `You owe SplitRush ${naira(s.owed)} after a member was refunded from an earning already released to you. It is taken from your next earnings, and withdrawals are paused until it is cleared.`),
          pay);
      }
      const upcoming = data.items.filter((i) => !['eligible', 'released', 'reversed'].includes(i.status));
      $('[data-earn-upcoming]').replaceChildren(...(upcoming.length ? upcoming.map((i) => {
        let when = i.awaitingDelivery ? 'Starts when you deliver access' : `Releases ${shortDate(i.releaseAt)}`;
        if (i.status === 'disputed') when = 'Frozen until the case is decided';
        if (i.status === 'on_hold') when = `Held by SplitRush${i.holdReason ? `: ${i.holdReason}` : ''}`;
        return row(`${i.serviceName} · ${i.memberName}`,
          `${i.awaitingDelivery ? 'Access not delivered yet' : `${shortDate(i.periodStart)} – ${shortDate(i.periodEnd)}`} · ${when}`,
          naira(i.amount), tag(i.label, i.status === 'on_hold' || i.status === 'disputed' ? 'cancelled' : 'pending'));
      }) : [empty('Nothing pending right now.')]));
      const released = data.items.filter((i) => ['eligible', 'released', 'reversed'].includes(i.status));
      $('[data-earn-released]').replaceChildren(...(released.length ? released.map((i) => row(`${i.serviceName} · ${i.memberName}`,
        i.status === 'reversed' ? 'Refunded in full to the member' : `Released ${shortDate(i.releasedAt)}${i.refunded ? ` · ${naira(i.refunded)} refunded to the member` : ''}`,
        naira(i.amount), tag(i.label, i.status === 'reversed' ? 'cancelled' : 'active'))) : [empty('No released earnings yet.')]));
      $('[data-earn-debts-section]').hidden = !data.debts.length;
      $('[data-earn-debts]').replaceChildren(...data.debts.map((d) => row(d.reason, `${shortDate(d.created_at)} · ${naira(d.recovered_amount)} recovered`,
        naira(d.amount), tag({ open: 'Owed', pending: 'Pending refund', settled: 'Cleared', cancelled: 'Cancelled' }[d.status] || d.status,
          d.status === 'settled' ? 'active' : (d.status === 'cancelled' ? '' : 'pending')))));
    } catch (error) {
      status.textContent = `Could not load earnings. ${error.message}`;
    }
  }

  // ---- Recent withdrawals (§4.4): date · bank · status badge · −amount ---------------------------------
  async function loadWithdrawals() {
    const list = $('[data-earn-withdrawals]');
    try {
      const rows = await requestJson('/api/wallet/withdrawals');
      $('[data-earn-all-withdrawals]').hidden = !rows.length;
      list.replaceChildren(...(rows.length ? rows.slice(0, 5).map((w) => {
        const [label, tone] = BADGE[w.displayStatus] || [w.displayStatus, ''];
        const li = document.createElement('li');
        li.className = 'wallet-withdrawal';
        li.append(makeText('span', 'wallet-withdrawal__date', shortDate(w.createdAt)), makeText('span', 'wallet-withdrawal__bank', w.destination),
          tag(label, tone), makeText('span', 'wallet-withdrawal__amount', `−${naira(w.amountKobo)}`));
        return li;
      }) : [empty('No withdrawals yet.')]));
    } catch (error) {
      list.replaceChildren(empty(`Could not load your withdrawals. ${error.message}`));
    }
  }

  const refresh = () => Promise.all([loadStatus(), loadEarnings(), loadWithdrawals()]);
  document.addEventListener('splitrush:withdrawal-requested', (event) => { status.textContent = (event.detail && event.detail.message) || ''; refresh(); });
  document.addEventListener('splitrush:payout-account-saved', () => { loadStatus(); });
  refresh();
})();

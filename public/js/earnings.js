// Sharer earnings (/home/earnings), from GET /api/owner/earnings. Shows held, frozen, available,
// paid-out and deducted money separately, release dates, withdrawals and anything owed.
(() => {
  const root = document.querySelector('[data-earnings]');
  if (!root || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, makeText, shortDate } = window.SplitRushDashboard;
  const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;
  const $ = (s) => root.querySelector(s);
  const status = $('[data-earnings-status]');
  // Withdrawal history (§10.3) uses the member-facing status from GET /api/wallet/withdrawals.
  // Older (Flutterwave) rows keep their own statuses.
  const WITHDRAWAL = {
    under_review: ['Under review', 'pending'], processing: ['Processing', 'pending'], paid: ['Paid', 'active'],
    failed: ['Failed', 'cancelled'], reversed: ['Reversed', 'cancelled'], not_processed: ['Not processed', 'cancelled'],
    pending_review: ['Under review', 'pending'], approved: ['Processing', 'pending'], uncertain: ['Processing', 'pending'],
    successful: ['Paid', 'active'], rejected: ['Not processed', 'cancelled'],
  };
  const RETURNED = new Set(['failed', 'reversed', 'not_processed', 'rejected']);
  const nairaExact = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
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

  async function load() {
    try {
      const data = await requestJson('/api/owner/earnings');
      const s = data.summary;
      $('[data-earn-available]').textContent = naira(s.available);
      $('[data-earn-hold]').textContent = naira(s.onHold);
      $('[data-earn-soon]').textContent = naira(s.releasingSoon);
      $('[data-earn-frozen]').textContent = naira(s.frozen);
      $('[data-earn-wpending]').textContent = naira(s.withdrawalPending);
      $('[data-earn-paid]').textContent = naira(s.paidOut);
      $('[data-earn-deducted]').textContent = naira(s.deducted);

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
            await load();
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
      }) : [empty('Nothing on hold right now.')]));

      const released = data.items.filter((i) => ['eligible', 'released', 'reversed'].includes(i.status));
      $('[data-earn-released]').replaceChildren(...(released.length ? released.map((i) => row(`${i.serviceName} · ${i.memberName}`,
        i.status === 'reversed' ? 'Refunded in full to the member' : `Released ${shortDate(i.releasedAt)}${i.refunded ? ` · ${naira(i.refunded)} refunded to the member` : ''}`,
        naira(i.amount), tag(i.label, i.status === 'reversed' ? 'cancelled' : 'active'))) : [empty('No released earnings yet.')]));

      const pending = $('[data-earn-pending]');
      pending.hidden = !s.pending;
      pending.textContent = s.pending ? `Pending earnings ${naira(s.pending)} · Pending earnings can't be withdrawn yet.` : '';

      $('[data-earn-debts-section]').hidden = !data.debts.length;
      $('[data-earn-debts]').replaceChildren(...data.debts.map((d) => row(d.reason, `${shortDate(d.created_at)} · ${naira(d.recovered_amount)} recovered`,
        naira(d.amount), tag({ open: 'Owed', pending: 'Pending refund', settled: 'Cleared', cancelled: 'Cancelled' }[d.status] || d.status,
          d.status === 'settled' ? 'active' : (d.status === 'cancelled' ? '' : 'pending')))));
    } catch (error) {
      status.textContent = `Could not load earnings. ${error.message}`;
    }
  }

  // Newest first: date, amount, fee, amount received, destination, status, copyable reference.
  function withdrawalRow(w) {
    const display = w.displayStatus || w.status;
    const [label, tone] = WITHDRAWAL[display] || [display, ''];
    const li = document.createElement('li');
    li.className = 'earn-row earn-row--withdrawal';
    const info = document.createElement('div');
    info.className = 'earn-row__info';
    const parts = [`${shortDate(w.createdAt)} · ${w.source === 'spending' ? 'Spending' : 'Earnings'} balance`];
    if (w.feeKobo) parts.push(`Fee ${nairaExact(w.feeKobo)} · You receive ${nairaExact(w.netKobo)}`);
    info.append(makeText('strong', '', w.destination), makeText('span', '', parts.join(' · ')), tag(label, tone));
    if (RETURNED.has(display)) info.append(makeText('span', 'earn-row__note', 'Funds returned to your available balance.'));
    const ref = document.createElement('span');
    ref.className = 'earn-row__ref';
    const code = makeText('code', '', w.reference);
    const copy = makeText('button', 'sub-link-btn', 'Copy reference');
    copy.type = 'button';
    copy.setAttribute('aria-label', `Copy reference ${w.reference}`);
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(w.reference); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select and copy it'; }
      setTimeout(() => { copy.textContent = 'Copy reference'; }, 2000);
    });
    ref.append(code, copy);
    info.append(ref);
    li.append(info, makeText('span', 'earn-row__amount', nairaExact(w.amountKobo)));
    return li;
  }
  async function loadWithdrawals() {
    const list = $('[data-earn-withdrawals]');
    try {
      const rows = await requestJson('/api/wallet/withdrawals');
      list.replaceChildren(...(rows.length ? rows.map(withdrawalRow) : [empty('No withdrawals yet.')]));
    } catch (error) {
      list.replaceChildren(empty(`Could not load your withdrawals. ${error.message}`));
    }
  }

  document.addEventListener('splitrush:withdrawal-requested', (event) => {
    status.textContent = (event.detail && event.detail.message) || '';
    load();
    loadWithdrawals();
  });
  load();
  loadWithdrawals();
})();

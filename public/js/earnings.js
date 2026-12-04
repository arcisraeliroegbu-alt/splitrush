// Sharer earnings (/home/earnings), from GET /api/owner/earnings. Shows held, frozen, available,
// paid-out and deducted money separately, release dates, withdrawals and anything owed.
(() => {
  const root = document.querySelector('[data-earnings]');
  if (!root || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, makeText, shortDate } = window.SplitRushDashboard;
  const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;
  const $ = (s) => root.querySelector(s);
  const status = $('[data-earnings-status]');
  const WITHDRAWAL = {
    pending_review: ['Awaiting review', 'pending'], approved: ['Approved, waiting to send', 'pending'], processing: ['Sending', 'pending'],
    uncertain: ['Being checked', 'pending'], successful: ['Paid', 'active'], failed: ['Failed, money returned', 'cancelled'],
    reversed: ['Reversed, money returned', 'cancelled'], rejected: ['Not approved, money returned', 'cancelled'], pending: ['Processing', 'pending'],
  };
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

      $('[data-earn-withdrawals]').replaceChildren(...(data.withdrawals.length ? data.withdrawals.map((w) => {
        const [label, tone] = WITHDRAWAL[w.status] || [w.status, ''];
        return row(`${w.bank_name} ••••${w.account_last4}`, `Requested ${shortDate(w.created_at)}${w.review_note && ['rejected'].includes(w.status) ? ` · ${w.review_note}` : ''}`,
          naira(w.amount), tag(label, tone));
      }) : [empty('No withdrawals yet.')]));

      $('[data-earn-debts-section]').hidden = !data.debts.length;
      $('[data-earn-debts]').replaceChildren(...data.debts.map((d) => row(d.reason, `${shortDate(d.created_at)} · ${naira(d.recovered_amount)} recovered`,
        naira(d.amount), tag({ open: 'Owed', pending: 'Pending refund', settled: 'Cleared', cancelled: 'Cancelled' }[d.status] || d.status,
          d.status === 'settled' ? 'active' : (d.status === 'cancelled' ? '' : 'pending')))));
    } catch (error) {
      status.textContent = `Could not load earnings. ${error.message}`;
    }
  }

  document.addEventListener('splitrush:withdrawal-requested', () => { status.textContent = 'Withdrawal requested. SplitRush will review it.'; load(); });
  load();
})();

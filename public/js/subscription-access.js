// One joined subscription (/home/subs/:id). Everything shown comes from GET /api/memberships/:id;
// every action calls the server, which applies the agreed rules and computes any money. Login
// details are fetched only when the joiner asks (each view is logged) and hidden again after 30s.
(() => {
  const root = document.querySelector('[data-sub-access]');
  if (!root || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, makeText, statusTag, shortDate, shortDateTime, makeTile } = window.SplitRushDashboard;
  const id = root.dataset.membershipId;
  const view = root.querySelector('[data-sub-root]');
  const status = root.querySelector('[data-sub-status]');
  const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;
  const send = (url, method, body, idempotent) => requestJson(url, {
    method,
    headers: {
      'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken(),
      ...(idempotent ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const el = (tag, className, children = []) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter(Boolean));
    return node;
  };
  const button = (text, className, onClick) => {
    const b = makeText('button', className, text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  const card = (title, ...children) => el('section', 'sub-card', [title ? makeText('h2', 'sub-card__title', title) : null, ...children]);
  const para = (text, className = '') => makeText('p', className, text);
  let detail = null;

  // ---- dialogs -------------------------------------------------------------------------------------
  const openDialog = (d) => { if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', ''); };
  const closeDialog = (d) => { if (typeof d.close === 'function') d.close(); else d.removeAttribute('open'); };
  document.querySelectorAll('[data-dialog-cancel]').forEach((b) => b.addEventListener('click', () => closeDialog(b.closest('dialog'))));

  const confirmDialog = document.querySelector('[data-confirm-dialog]');
  let confirmWork = null;
  function askConfirm(title, body, okLabel, work) {
    confirmDialog.querySelector('[data-confirm-title]').textContent = title;
    confirmDialog.querySelector('[data-confirm-body]').textContent = body;
    confirmDialog.querySelector('[data-confirm-ok]').textContent = okLabel;
    confirmDialog.querySelector('[data-confirm-error]').textContent = '';
    confirmWork = work;
    openDialog(confirmDialog);
  }
  confirmDialog.querySelector('[data-confirm-form]').addEventListener('submit', async (event) => {
    event.preventDefault();
    const ok = confirmDialog.querySelector('[data-confirm-ok]');
    ok.disabled = true;
    try { await confirmWork(); closeDialog(confirmDialog); await load(); } catch (error) {
      confirmDialog.querySelector('[data-confirm-error]').textContent = error.message;
    } finally { ok.disabled = false; }
  });

  async function act(work, doneMessage) {
    status.textContent = '';
    try { await work(); if (doneMessage) status.textContent = doneMessage; await load(); } catch (error) { status.textContent = error.message; }
  }

  // ---- login details / invite link ----------------------------------------------------------------
  // Shared logins (Password) and invite links work the same way: fetched only on request from the
  // paid-member endpoint, never stored in the browser, hidden again after 30 seconds.
  function credentialsBlock(method) {
    const box = el('div', 'sub-creds');
    const reveal = button(method === 'invite_link' ? 'Show invite link' : 'Show login details', 'button', async () => {
      reveal.disabled = true;
      try {
        const creds = await requestJson(`/api/memberships/${encodeURIComponent(id)}/credentials`);
        box.replaceChildren();
        const row = (label, value, secret) => {
          const valueEl = makeText('dd', 'sub-creds__value', secret ? '••••••••••' : value);
          const actions = el('div', 'sub-creds__actions');
          if (secret) {
            const show = button('Show', 'sub-link-btn', () => {
              const hidden = valueEl.textContent !== value;
              valueEl.textContent = hidden ? value : '••••••••••';
              show.textContent = hidden ? 'Hide' : 'Show';
            });
            actions.append(show);
          }
          actions.append(button('Copy', 'sub-link-btn', async () => {
            try { await navigator.clipboard.writeText(value); status.textContent = `${label} copied.`; } catch { status.textContent = 'Copy is not available in this browser.'; }
          }));
          return el('div', 'sub-creds__row', [makeText('dt', '', label), valueEl, actions]);
        };
        const dl = el('dl', 'sub-creds__list');
        if (creds.inviteLink) {
          const linkRow = row('Invite link', creds.inviteLink, false);
          // Only an https link (the server accepts nothing else) opens, in a new tab without a referrer.
          let safe = null;
          try { const u = new URL(creds.inviteLink); if (u.protocol === 'https:') safe = u.href; } catch { safe = null; }
          if (safe) {
            const open = makeText('a', 'sub-link-btn', 'Open');
            Object.assign(open, { href: safe, target: '_blank', rel: 'noopener noreferrer' });
            linkRow.querySelector('.sub-creds__actions').prepend(open);
          }
          dl.append(linkRow);
        }
        if (creds.username) dl.append(row('Email or username', creds.username, false));
        if (creds.password) dl.append(row('Password', creds.password, true));
        if (creds.instructions) dl.append(el('div', 'sub-creds__row', [makeText('dt', '', 'Note'), makeText('dd', 'sub-creds__value', creds.instructions)]));
        box.append(dl, para(creds.inviteLink
          ? 'Hidden again in 30 seconds. Only use it to join yourself; do not share it.'
          : 'Hidden again in 30 seconds. Do not change the password or profile settings.', 'share-hint'));
        window.setTimeout(() => { box.replaceChildren(reveal); reveal.disabled = false; }, 30000);   // nothing stays on screen
      } catch (error) {
        status.textContent = error.message;
        reveal.disabled = false;
      }
    });
    box.append(reveal);
    return box;
  }

  // ---- report / case / renew ---------------------------------------------------------------------------
  const REASONS = {
    never_received: 'I never received access', invite_missing: 'The invite did not arrive', login_wrong: 'The login details do not work',
    lost_access: 'I lost access', wrong_plan: 'Wrong plan or service', other: 'Something else',
  };
  const REPORT_TO_DISPUTE = {
    never_received: 'no_access', invite_missing: 'no_access', login_wrong: 'access_stopped',
    lost_access: 'access_stopped', wrong_plan: 'wrong_plan_or_service', other: 'other_fulfilment_failure',
  };
  const reportDialog = document.querySelector('[data-report-dialog]');
  const reportForm = reportDialog.querySelector('[data-report-form]');
  function openReport() {
    const { membership: m, listing } = detail;
    const toCase = m.status === 'expired';
    const confirmedByMe = m.accessConfirmedAt && m.confirmedBy === 'joiner';
    const keys = ['never_received', listing.sharingMethod === 'invitation' ? 'invite_missing' : 'login_wrong', 'lost_access', 'wrong_plan', 'other']
      .filter((k) => !(confirmedByMe && ['never_received', 'invite_missing'].includes(k)));
    reportDialog.querySelector('[data-report-reasons]').replaceChildren(...keys.map((k, i) => {
      const label = document.createElement('label');
      label.className = 'join-method';
      const input = document.createElement('input');
      Object.assign(input, { type: 'radio', name: 'reason', value: k, checked: i === 0 });
      const text = k === 'login_wrong' && listing.sharingMethod === 'invite_link' ? 'The invite link does not work' : REASONS[k];
      label.append(input, el('span', 'join-method__text', [makeText('strong', '', text)]), makeText('span', 'join-method__radio', ''));
      return label;
    }));
    reportDialog.querySelector('[data-report-lead]').textContent = toCase
      ? 'Your 30-day period has ended, so this goes straight to SplitRush as a case. The host gets 48 hours to respond.'
      : 'Your host has 24 hours to fix it. We record the time it started.';
    reportDialog.querySelector('[data-report-min]').textContent = `At least ${toCase ? 20 : 5} characters. Never share passwords here.`;
    reportForm.reset();
    reportForm.querySelector('[data-report-error]').textContent = '';
    openDialog(reportDialog);
  }
  reportForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = reportForm.querySelector('[data-report-error]');
    const reason = (reportForm.querySelector('input[name="reason"]:checked') || {}).value;
    const description = reportForm.description.value.trim();
    const startedAt = reportForm.startedAt.value ? new Date(reportForm.startedAt.value).toISOString() : undefined;
    const toCase = detail.membership.status === 'expired';
    if (!reason) { err.textContent = 'Choose what is wrong.'; return; }
    if (description.length < (toCase ? 20 : 5)) { err.textContent = `Describe the problem in at least ${toCase ? 20 : 5} characters.`; return; }
    const submit = reportForm.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      if (toCase) {
        const d = await send('/api/disputes', 'POST', { membershipId: id, reason: REPORT_TO_DISPUTE[reason], description, startedAt });
        closeDialog(reportDialog);
        if (d.status === 'late_rejected') { status.textContent = d.message || 'The 48-hour window has closed.'; await load(); return; }
        window.location.assign(`/home/cases/${encodeURIComponent(d.id)}`);
        return;
      }
      await send(`/api/memberships/${encodeURIComponent(id)}/report-access`, 'POST', { reason, description, startedAt });
      closeDialog(reportDialog);
      status.textContent = 'Report sent. Your host has 24 hours to fix it.';
      await load();
    } catch (error) { err.textContent = error.message; } finally { submit.disabled = false; }
  });

  const caseDialog = document.querySelector('[data-case-dialog]');
  const caseForm = caseDialog.querySelector('[data-case-form]');
  caseForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = caseForm.querySelector('[data-case-error]');
    const description = caseForm.description.value.trim();
    if (description.length < 20) { err.textContent = 'Describe what happened in at least 20 characters.'; return; }
    const interruption = detail.interruption;
    const submit = caseForm.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const d = await send('/api/disputes', 'POST', {
        membershipId: id, reason: REPORT_TO_DISPUTE[(interruption && interruption.reason) || 'other'], description,
      });
      window.location.assign(`/home/cases/${encodeURIComponent(d.id)}`);
    } catch (error) { err.textContent = error.message; submit.disabled = false; }
  });

  const emailDialog = document.querySelector('[data-email-dialog]');
  const emailForm = emailDialog.querySelector('[data-email-form]');
  emailForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = emailForm.querySelector('[data-email-error]');
    try {
      await send(`/api/memberships/${encodeURIComponent(id)}/invite-email`, 'PATCH', { email: emailForm.email.value.trim() });
      closeDialog(emailDialog);
      status.textContent = 'Invite email updated. Your host was told.';
      await load();
    } catch (error) { err.textContent = error.message; }
  });

  const renewDialog = document.querySelector('[data-renew-dialog]');
  const renewPay = renewDialog.querySelector('[data-renew-pay]');
  let renewPoll = null;

  // "Renewed!": only after the server confirmed the payment. Closes by itself after 4 seconds; a tap or Escape
  // closes it sooner.
  const RENEWED_MS = 4000;
  const renewedDialog = document.querySelector('[data-renewed-dialog]');
  let renewedTimer = null;
  function closeRenewed() {
    window.clearTimeout(renewedTimer);
    if (!renewedDialog.open || renewedDialog.classList.contains('is-leaving')) return;
    renewedDialog.classList.add('is-leaving');
    window.setTimeout(() => { closeDialog(renewedDialog); renewedDialog.classList.remove('is-leaving'); }, 250);
  }
  renewedDialog.addEventListener('click', closeRenewed);
  renewedDialog.addEventListener('close', () => window.clearTimeout(renewedTimer));
  function showRenewed() {
    status.textContent = '';
    closeDialog(renewDialog);
    openDialog(renewedDialog);
    window.SplitRushConfetti?.(renewedDialog.querySelector('[data-renewed-confetti]'));
    window.clearTimeout(renewedTimer);
    renewedTimer = window.setTimeout(closeRenewed, RENEWED_MS);
  }
  async function openRenew() {
    const err = renewDialog.querySelector('[data-renew-error]');
    err.textContent = '';
    renewDialog.querySelector('[data-renew-transfer]').hidden = true;
    renewDialog.querySelector('[data-renew-methods]').hidden = false;
    renewPay.hidden = false;
    renewPay.disabled = true;
    openDialog(renewDialog);
    try {
      const [quote, wallet] = await Promise.all([
        requestJson(`/api/memberships/${encodeURIComponent(id)}/renewal-quote`),
        requestJson('/api/wallet').catch(() => null),
      ]);
      const row = (dt, dd, total) => { const d = el('div', total ? 'join-summary__total' : '', [makeText('dt', '', dt), makeText('dd', '', dd)]); return d; };
      renewDialog.querySelector('[data-renew-summary]').replaceChildren(
        row('Seat price', naira(quote.seatPrice)), row('SplitRush fee (10%)', naira(quote.platformFee)), row('Total', naira(quote.total), true));
      if (wallet) renewDialog.querySelector('[data-renew-wallet-line]').textContent = `Balance ${naira(wallet.availableBalance)}`;
      // Bank transfer only when the server has it on (SEAT_BANK_TRANSFER_ENABLED); otherwise wallet only.
      const bankOption = renewDialog.querySelector('[data-renew-bank-option]');
      bankOption.hidden = !(wallet && wallet.bankTransferEnabled === true);
      if (bankOption.hidden) renewDialog.querySelector('input[name="renew-method"][value="wallet"]').checked = true;
      renewPay.textContent = `Pay ${naira(quote.total)}`;
      renewPay.disabled = false;
    } catch (error) { err.textContent = error.message; }
  }
  renewPay.addEventListener('click', async () => {
    const err = renewDialog.querySelector('[data-renew-error]');
    const method = (renewDialog.querySelector('input[name="renew-method"]:checked') || {}).value;
    renewPay.disabled = true;
    err.textContent = '';
    try {
      const result = await send(`/api/memberships/${encodeURIComponent(id)}/renew`, 'POST', { method }, true);
      if (method === 'wallet') { showRenewed(); await load(); return; }
      renewDialog.querySelector('[data-renew-methods]').hidden = true;
      const t = renewDialog.querySelector('[data-renew-transfer]');
      t.hidden = false;
      t.querySelector('[data-renew-amount]').textContent = naira(result.providerAmount || result.amount);
      t.querySelector('[data-renew-bank]').textContent = result.bankName;
      t.querySelector('[data-renew-account]').textContent = result.accountNumber;
      t.querySelector('[data-renew-expiry]').textContent = shortDateTime(result.expiresAt);
      renewDialog.querySelector('[data-renew-hint]').textContent = 'Send the exact amount. We confirm it with Flutterwave automatically.';
      renewPay.hidden = true;
      window.clearInterval(renewPoll);
      renewPoll = window.setInterval(async () => {
        try {
          const s = await requestJson(`/api/payments/${encodeURIComponent(result.paymentId)}/status`);
          if (s.status === 'successful') { window.clearInterval(renewPoll); showRenewed(); await load(); }
          if (s.status === 'refunded') { window.clearInterval(renewPoll); err.textContent = 'The seat was no longer available, so the money was added to your wallet.'; }
        } catch { /* keep polling */ }
      }, 6000);
    } catch (error) { err.textContent = error.message; renewPay.disabled = false; }
  });
  renewDialog.addEventListener('close', () => window.clearInterval(renewPoll));

  // ---- rendering ---------------------------------------------------------------------------------------
  // "DM Vendor": a WhatsApp link the SERVER built (GET /api/memberships/:id -> contact), present only for a
  // live paid seat whose host switched it on (or SplitRush support for Official Store seats). No link, no button.
  function contactLink() {
    const c = detail.contact;
    if (!c || typeof c.url !== 'string' || !c.url.startsWith('https://wa.me/')) return null;
    const a = document.createElement('a');
    a.className = 'button button--secondary sub-dm';
    a.href = c.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    ['M20.5 11.6a8.5 8.5 0 0 1-12.6 7.5L3.5 20.5l1.4-4.3A8.5 8.5 0 1 1 20.5 11.6z', 'M9 8.5c.3 2.6 2.9 5.2 5.5 5.5l1.2-1.2-1.8-1-1 .6a4.4 4.4 0 0 1-2.3-2.3l.6-1-1-1.8z'].forEach((d) => {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    });
    a.append(svg, document.createTextNode(c.label || 'DM Vendor'));
    a.setAttribute('aria-label', `${c.label || 'DM Vendor'} on WhatsApp (opens in a new tab)`);
    return a;
  }

  function header() {
    const { membership: m, listing } = detail;
    document.querySelector('[data-sub-title]').textContent = listing.serviceName;
    return el('section', 'sub-head', [
      makeTile({ service_name: listing.serviceName, logo_path: listing.logoPath }),
      el('div', 'sub-head__name', [makeText('p', 'sub-head__plan', listing.planName || listing.title), statusTag(m.statusKey)]),
    ]);
  }

  function accessCard() {
    const { membership: m, listing } = detail;
    if (!m.deliveredAt || !['active', 'disputed'].includes(m.status)) return null;
    if (listing.sharingMethod === 'credentials') return card('Your login details', credentialsBlock('credentials'));
    if (listing.sharingMethod === 'invite_link') return card('Your invite link', credentialsBlock('invite_link'));
    return card('Your invite',
      para(`Invite sent to ${m.inviteEmail || 'your email'} on ${shortDateTime(m.deliveredAt)}.`),
      para('Check your inbox (and spam), then accept it in the service.', 'share-hint'));
  }

  function statusCard() {
    const { membership: m, listing, interruption, dispute, leaveQuote } = detail;
    const key = m.statusKey;
    if (key === 'waiting') {
      const box = card('Waiting for access',
        para(`Your host must deliver access by ${shortDateTime(m.deliveryDeadline)}. We will notify you and email you.`));
      const invited = listing.sharingMethod === 'invitation';
      if (invited) box.append(para(`The invite will be sent to ${m.inviteEmail}.`, 'share-hint'));
      const actions = [
        invited ? button('Change invite email', 'button button--secondary', () => { emailForm.email.value = m.inviteEmail || ''; emailForm.querySelector('[data-email-error]').textContent = ''; openDialog(emailDialog); }) : null,
        contactLink(),
      ].filter(Boolean);
      if (actions.length) box.append(el('div', 'sub-actions', actions));
      return box;
    }
    if (key === 'overdue') {
      return card('Your host missed the deadline',
        para(`Access was due by ${shortDateTime(m.deliveryDeadline)}. You can cancel now for a full refund to your SplitRush wallet, or keep waiting.`),
        el('div', 'sub-actions', [button('Cancel for full refund', 'button', () => askConfirm('Cancel and get a full refund?',
          `${naira(detail.payment.amount)} goes back to your SplitRush wallet. This seat will end.`, 'Cancel and refund',
          () => send(`/api/memberships/${encodeURIComponent(id)}/cancel-no-delivery`, 'POST', undefined, true)))]));
    }
    if (key === 'access_ready' || key === 'fixed') {
      return card(key === 'fixed' ? 'Your host says it is fixed' : 'Does it work?',
        para(key === 'fixed' ? 'Please check your access and let us know.' : 'Check your access, then tell us. If we do not hear from you within 3 days, we will treat it as working.'),
        el('div', 'sub-actions', [
          button('It works', 'button', () => act(() => send(`/api/memberships/${encodeURIComponent(id)}/confirm-access`, 'POST'), 'Thanks! Enjoy your subscription.')),
          button(key === 'fixed' ? 'Still not working' : 'Report a problem', 'button button--secondary', openReport),
          contactLink(),
        ]));
    }
    if ((key === 'problem' || key === 'fix_overdue') && interruption) {
      const box = card(key === 'problem' ? 'Problem reported' : 'Not fixed within 24 hours',
        para(`${REASONS[interruption.reason] || 'Access problem'} · reported ${shortDateTime(interruption.reported_at)}`),
        interruption.description ? para(interruption.description, 'sub-quote') : null);
      if (interruption.sharer_note) box.append(para(`Host replied (${shortDateTime(interruption.sharer_note_at)}): ${interruption.sharer_note}`, 'sub-quote'));
      if (key === 'problem') {
        box.append(para(`Your host has until ${shortDateTime(interruption.fix_deadline)} to fix it.`, 'share-hint'));
        const dm = contactLink();
        if (dm) box.append(el('div', 'sub-actions', [dm]));
      } else {
        if (interruption.joiner_choice === 'wait') box.append(para('You chose to keep waiting. You can still leave or ask SplitRush at any time.', 'share-hint'));
        const back = leaveQuote ? leaveQuote.amount + (leaveQuote.prepaidAmount || 0) : 0;
        const leaveText = back > 0 ? `Leave and get ${naira(back)} back` : 'Leave this seat';
        box.append(el('div', 'sub-actions', [
          interruption.joiner_choice === 'wait' ? null : button('Keep waiting', 'button button--secondary', () => act(() => send(`/api/memberships/${encodeURIComponent(id)}/wait`, 'POST'), 'Your host was told you are still waiting.')),
          button(leaveText, 'button', () => askConfirm('Leave this seat?',
            back > 0
              ? `${naira(back)} (the time without access${leaveQuote.prepaidAmount ? ' and the next 30 days you already paid for' : ''}) goes back to your SplitRush wallet. Your access ends now.${leaveQuote.earlierClaim ? ' You said the problem started earlier than this refund can count. To ask for that time too, open a SplitRush case instead of leaving.' : ''}`
              : 'Your access ends now.', 'Leave seat',
            () => send(`/api/memberships/${encodeURIComponent(id)}/leave`, 'POST', undefined, true))),
          button('Ask SplitRush to step in', 'button button--secondary', () => { caseForm.reset(); caseForm.querySelector('[data-case-error]').textContent = ''; openDialog(caseDialog); }),
        ]));
      }
      return box;
    }
    if (key === 'in_review' && dispute) {
      const link = makeText('a', 'button', 'Open case');
      link.href = `/home/cases/${encodeURIComponent(dispute.id)}`;
      return card('SplitRush is reviewing a case', para('We will update you here and by email.'), el('div', 'sub-actions', [link]));
    }
    if (key === 'ended') {
      return card('Your 30-day period has ended',
        para(`Access ended on ${shortDateTime(m.endDate)}. If something went wrong, report it before ${shortDateTime(m.reportWindowEnds)}.`),
        el('div', 'sub-actions', [button('Renew', 'button', openRenew), button('Report a problem', 'button button--secondary', openReport)]));
    }
    if (key === 'completed') return card('Completed', para(`This seat ended on ${shortDate(m.endDate)}.`), el('div', 'sub-actions', [button('Renew', 'button', openRenew)]));
    if (key === 'refunded' || key === 'cancelled' || key === 'left') {
      return card({ refunded: 'Refunded', cancelled: 'Cancelled', left: 'You left this seat' }[key], para('Any refund is shown below and in your wallet history.'));
    }
    // active / ending_soon
    return el('div', 'sub-actions sub-actions--plain', [
      key === 'ending_soon' ? button('Renew', 'button', openRenew) : null,
      button('Report a problem', 'button button--secondary', openReport),
      contactLink(),
      key === 'active' ? button('Renew early', 'button button--secondary', openRenew) : null,
    ]);
  }

  function checksCard() {
    const pending = detail.pendingChecks || [];
    // Only on a seat with no open problem or case (otherwise the question contradicts the report).
    if (!pending.length || !['active', 'ending_soon', 'ended'].includes(detail.membership.statusKey)) return null;
    const check = detail.membership.statusKey === 'ended' ? pending.find((c) => c.check_type === 'expiry') : pending[0];
    if (!check) return null;
    const question = check.check_type === 'expiry' ? 'Did your access work until the end?' : 'Do you still have access?';
    const answer = (response) => act(() => send(`/api/memberships/${encodeURIComponent(id)}/access-check`, 'POST', { checkType: check.check_type, response }),
      response === 'yes' ? 'Thanks for confirming.' : 'Thanks. We told your host to fix it.');
    return card(question, el('div', 'sub-actions', [button('Yes', 'button', () => answer('yes')), button('No', 'button button--secondary', () => answer('no'))]));
  }

  function seatCard() {
    const { membership: m, payment, listing } = detail;
    const rows = [];
    const add = (dt, dd) => { if (dd) rows.push(el('div', '', [makeText('dt', '', dt), makeText('dd', '', dd)])); };
    add('Host', listing.hostName);
    if (m.deliveredAt) {
      add('Started', shortDate(m.startDate));
      add('Ends', shortDate(m.endDate));
      const days = Math.ceil((new Date(m.endDate) - Date.now()) / 86400000);
      if (['active', 'disputed'].includes(m.status) && days > 0) add('Days left', String(days));
    } else {
      add('Starts', 'When your host delivers access (you always get the full 30 days)');
    }
    if (payment.amount) add('Paid', `${naira(payment.amount)}${payment.method ? ` · ${payment.method === 'bank_transfer' ? 'bank transfer' : payment.method}` : ''}`);
    return card('Your seat', el('dl', 'join-summary', rows));
  }

  function historyCard() {
    const { membership: m, refunds, disputes } = detail;
    const items = [['Paid', m.createdAt]];
    if (m.deliveredAt) items.push(['Access delivered', m.deliveredAt]);
    if (m.accessConfirmedAt) items.push([m.confirmedBy === 'timeout' ? 'Marked as working (no reply in 3 days)' : 'You confirmed it works', m.accessConfirmedAt]);
    (detail.interruptions || []).forEach((i) => {
      items.push([`Problem reported: ${REASONS[i.reason] || 'access problem'}`, i.reported_at]);
      if (i.restored_at) items.push(['Host said it was fixed', i.restored_at]);
    });
    (refunds || []).forEach((r) => items.push([`Refund ${naira(r.amount)} (${r.status === 'completed' ? 'in your wallet' : 'processing'})`, r.credited_at || r.created_at]));
    items.sort((a, b) => new Date(a[1]) - new Date(b[1]));
    const list = el('ol', 'sub-timeline', items.map(([label, at]) => el('li', '', [makeText('span', '', label), makeText('time', '', shortDateTime(at))])));
    const caseLinks = (disputes || []).map((d) => { const a = makeText('a', 'sub-link', `Case from ${shortDate(d.opened_at)} (${d.status.replace(/_/g, ' ')})`); a.href = `/home/cases/${encodeURIComponent(d.id)}`; return a; });
    return card('History', list, ...caseLinks);
  }

  function render() {
    view.replaceChildren(header(), checksCard() || '', statusCard() || '', accessCard() || '', seatCard(), historyCard());
  }

  async function load() {
    try {
      detail = await requestJson(`/api/memberships/${encodeURIComponent(id)}`);
      render();
    } catch (error) {
      view.replaceChildren(makeText('p', 'dashboard-empty', `Could not load this subscription. ${error.message}`));
    }
  }
  // "Renew" on My subs links here with ?renew=1: open the existing renewal dialog once. The server
  // (renewal quote and payment) decides whether this seat can be renewed and at what price.
  // "Report a problem" on an active card links here with ?report=1: open the report form once, only while
  // this seat can still be reported (the page shows its status otherwise; the server checks again).
  const REPORTABLE = ['access_ready', 'fixed', 'active', 'ending_soon', 'ended'];
  load().then(() => {
    const url = new URL(window.location.href);
    const wanted = ['renew', 'report'].find((name) => url.searchParams.get(name) === '1');
    if (!wanted) return;
    url.searchParams.delete('renew');
    url.searchParams.delete('report');
    window.history.replaceState(null, '', url);
    if (!detail) return;
    if (wanted === 'renew') openRenew();
    else if (REPORTABLE.includes(detail.membership.statusKey)) openReport();
  });
})();

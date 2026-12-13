// My shared plans (/home/listings). The page is server-rendered; each action calls an existing API
// and then reloads so the numbers always come from the database:
//   pause / close        PATCH /api/subscriptions/:id {status}
//   edit                 PATCH /api/subscriptions/:id {profitPercent, description} for calculated
//                        (profit-share) offers, {planPrice, totalSeats, description} for legacy ones
//                        (back to review). New prices come only from GET /api/plans/:id/pricing.
//   login details/link   PUT   /api/subscriptions/:id/credentials (encrypted server-side)
//   approve / reject     POST  /api/join-requests/:id/approve|reject
//   deliver invite       POST  /api/memberships/:id/invitation-sent (after confirming the exact email)
//   access fixed / reply POST  /api/memberships/:id/access-restored, /reply
//   WhatsApp switch      PUT   /api/subscriptions/:id/whatsapp {enabled} (saved at once, no reload)
(() => {
  const page = document.querySelector('[data-my-listings]');
  if (!page || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, makeText } = window.SplitRushDashboard;

  const send = (url, method, body) => requestJson(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  // ---- Dialog helpers ---------------------------------------------------------------------------
  function openDialog(dialog) {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }
  function closeDialog(dialog) {
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }
  document.querySelectorAll('[data-dialog-cancel]').forEach((button) => {
    button.addEventListener('click', () => closeDialog(button.closest('dialog')));
  });

  async function run(button, errorEl, work) {
    button.disabled = true;
    errorEl.textContent = '';
    try {
      await work();
      window.location.reload();
    } catch (error) {
      errorEl.textContent = error.message;
      button.disabled = false;
    }
  }

  // ---- "Members can WhatsApp me" switch ----------------------------------------------------------
  page.addEventListener('change', async (event) => {
    const toggle = event.target.closest('[data-whatsapp-toggle]');
    if (!toggle) return;
    const enabled = toggle.checked;
    const status = page.querySelector(`[data-whatsapp-status="${CSS.escape(toggle.dataset.id)}"]`);
    toggle.disabled = true;
    if (status) status.textContent = '';
    try {
      await send(`/api/subscriptions/${encodeURIComponent(toggle.dataset.id)}/whatsapp`, 'PUT', { enabled });
      if (status) status.textContent = enabled ? 'Members with a paid, active seat can now WhatsApp you.' : 'Members can no longer WhatsApp you from this offer.';
    } catch (error) {
      toggle.checked = !enabled;
      if (status) status.textContent = error.message;
    } finally {
      toggle.disabled = false;
    }
  });

  // ---- Confirm dialog (pause, close, approve, reject, invite sent) ------------------------------
  const confirmDialog = document.querySelector('[data-confirm-dialog]');
  const confirmForm = confirmDialog.querySelector('[data-confirm-form]');
  const confirmOk = confirmDialog.querySelector('[data-confirm-ok]');
  const confirmError = confirmDialog.querySelector('[data-confirm-error]');
  let pending = null;

  function askConfirm(title, body, okLabel, work) {
    confirmDialog.querySelector('[data-confirm-title]').textContent = title;
    confirmDialog.querySelector('[data-confirm-body]').textContent = body;
    confirmOk.textContent = okLabel;
    confirmOk.disabled = false;
    confirmError.textContent = '';
    pending = work;
    openDialog(confirmDialog);
  }
  confirmForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending) run(confirmOk, confirmError, pending);
  });

  const keepNote = (members) => (Number(members) > 0
    ? `${members} paid ${Number(members) === 1 ? 'member keeps' : 'members keep'} their seat until the current period ends.`
    : 'No paid members are affected.');

  const ACTIONS = {
    pause: (d) => askConfirm('Pause this offer?', `New people can’t join ${d.name} while it’s paused. ${keepNote(d.members)} To resume it later, contact support.`, 'Pause offer',
      () => send(`/api/subscriptions/${encodeURIComponent(d.id)}`, 'PATCH', { status: 'paused' })),
    close: (d) => askConfirm('Close this offer?', `${d.name} will stop taking new members. This can’t be undone. ${keepNote(d.members)}`, 'Close offer',
      () => send(`/api/subscriptions/${encodeURIComponent(d.id)}`, 'PATCH', { status: 'closed' })),
    approve: (d) => askConfirm('Approve this person?', `${d.name} will have 30 minutes to pay. Their seat stays held until then.`, 'Approve',
      () => send(`/api/join-requests/${encodeURIComponent(d.id)}/approve`, 'POST')),
    reject: (d) => askConfirm('Reject this request?', `${d.name} will be told the request was declined. Nothing was charged.`, 'Reject',
      () => send(`/api/join-requests/${encodeURIComponent(d.id)}/reject`, 'POST')),
    fixed: (d) => askConfirm('Is access working again?', `${d.name} will be asked to check and confirm. If it still does not work, the same report reopens and the time keeps counting.`, 'Access is fixed',
      () => send(`/api/memberships/${encodeURIComponent(d.id)}/access-restored`, 'POST')),
    deliver: openDeliver,
    reply: openReply,
    edit: openEdit,
    credentials: openCredentials,
  };

  // ---- Deliver an invite (S2): only after confirming the exact email ----------------------------
  const deliverDialog = document.querySelector('[data-deliver-dialog]');
  const deliverForm = deliverDialog.querySelector('[data-deliver-form]');
  const deliverCheck = deliverDialog.querySelector('[data-deliver-check]');
  const deliverSubmit = deliverDialog.querySelector('[data-deliver-submit]');
  let delivering = null;
  function openDeliver(d) {
    delivering = d;
    deliverDialog.querySelector('[data-deliver-title]').textContent = `Invite ${d.name}`;
    deliverDialog.querySelector('[data-deliver-email]').textContent = d.email;
    deliverDialog.querySelector('[data-deliver-error]').textContent = '';
    deliverCheck.checked = false;
    deliverSubmit.disabled = true;
    openDialog(deliverDialog);
  }
  deliverCheck.addEventListener('change', () => { deliverSubmit.disabled = !deliverCheck.checked; });
  deliverDialog.querySelector('[data-deliver-copy]').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(delivering.email); deliverDialog.querySelector('[data-deliver-error]').textContent = 'Email copied.'; } catch { /* copy not available */ }
  });
  deliverForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!deliverCheck.checked) return;
    run(deliverSubmit, deliverDialog.querySelector('[data-deliver-error]'),
      () => send(`/api/memberships/${encodeURIComponent(delivering.id)}/invitation-sent`, 'POST'));
  });

  // ---- Reply to a problem report -----------------------------------------------------------------
  const replyDialog = document.querySelector('[data-reply-dialog]');
  const replyForm = replyDialog.querySelector('[data-reply-form]');
  let replying = null;
  function openReply(d) {
    replying = d;
    replyForm.reset();
    replyDialog.querySelector('[data-reply-title]').textContent = `Reply to ${d.name}`;
    replyDialog.querySelector('[data-reply-error]').textContent = '';
    openDialog(replyDialog);
  }
  replyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const note = replyForm.note.value.trim();
    if (!note) { replyDialog.querySelector('[data-reply-error]').textContent = 'Write a reply first.'; return; }
    run(replyForm.querySelector('[type="submit"]'), replyDialog.querySelector('[data-reply-error]'),
      () => send(`/api/memberships/${encodeURIComponent(replying.id)}/reply`, 'POST', { note }));
  });

  page.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || !ACTIONS[button.dataset.action]) return;
    ACTIONS[button.dataset.action](button.dataset);
  });

  // ---- Edit (profit or legacy price/seats, notes) -------------------------------------------------
  const editDialog = document.querySelector('[data-edit-dialog]');
  const editForm = editDialog.querySelector('[data-edit-form]');
  const editError = editDialog.querySelector('[data-edit-error]');
  const editQuote = editDialog.querySelector('[data-edit-quote]');
  const PROFIT_MIN = Number(document.querySelector('[data-my-listings]').dataset.profitMin) || 15;
  const PROFIT_MAX = Number(document.querySelector('[data-my-listings]').dataset.profitMax) || 25;
  const exact = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: Number(kobo) % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
  let editing = null;
  let quoteTimer = 0;
  let quoteSeq = 0;
  const calculated = () => editing && editing.model === 'profit_share';

  // Shows the server's breakdown for the profit being typed (nothing is calculated here).
  async function showEditQuote() {
    const seq = ++quoteSeq;
    const value = editForm.profit.value.trim();
    editQuote.replaceChildren();
    if (!value || !editing.planId) return;
    try {
      const q = await requestJson(`/api/plans/${encodeURIComponent(editing.planId)}/pricing?profitPercent=${encodeURIComponent(value)}`);
      if (seq !== quoteSeq) return;
      const p = q.pricing;
      const rows = [
        ['Seat price', exact(p.seatPrice)],
        ['Your net profit', exact(p.netProfit)],
        [`Total income if all ${p.sellableSeats} seats fill`, exact(p.totalIncome)],
      ];
      editQuote.replaceChildren(...rows.map(([term, amount], index) => {
        const row = document.createElement('div');
        if (index === rows.length - 1) row.className = 'join-summary__total';
        row.append(makeText('dt', '', term), makeText('dd', '', amount));
        return row;
      }));
      editError.textContent = '';
    } catch (error) {
      if (seq === quoteSeq) editError.textContent = error.message;
    }
  }

  function openEdit(d) {
    editing = d;
    const calc = calculated();
    editDialog.querySelector('[data-edit-profit-group]').hidden = !calc;
    editDialog.querySelectorAll('[data-edit-legacy]').forEach((group) => { group.hidden = calc; });
    if (calc) {
      editForm.profit.min = String(PROFIT_MIN);
      editForm.profit.max = String(PROFIT_MAX);
      editForm.profit.value = d.profit;
      editDialog.querySelector('[data-edit-profit-hint]').textContent =
        `Between ${PROFIT_MIN}% and ${PROFIT_MAX}%. SplitRush works out the new seat price; members already paid keep their price.`;
      showEditQuote();
    } else {
      editForm.price.value = d.price;
      editForm.seats.value = d.seats;
      editForm.seats.min = String(Math.max(1, Number(d.minSeats) || 0));
      editDialog.querySelector('[data-edit-seats-hint]').textContent = Number(d.minSeats) > 0
        ? `At least ${d.minSeats}: seats already filled or held can’t be removed.`
        : '';
    }
    editForm.description.value = d.description || '';
    editDialog.querySelector('[data-edit-name]').textContent = d.name;
    editError.textContent = '';
    openDialog(editDialog);
  }

  editForm.profit.addEventListener('input', () => {
    window.clearTimeout(quoteTimer);
    quoteTimer = window.setTimeout(showEditQuote, 250);
  });

  editForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const body = {};
    if (calculated()) {
      const profit = Number(editForm.profit.value);
      if (!Number.isFinite(profit) || profit < PROFIT_MIN || profit > PROFIT_MAX) {
        editError.textContent = `Enter a profit between ${PROFIT_MIN}% and ${PROFIT_MAX}%.`; return;
      }
      if (profit !== Number(editing.profit)) body.profitPercent = profit;
    } else {
      const price = Number(editForm.price.value);
      const seats = Number(editForm.seats.value);
      if (!Number.isInteger(price) || price < 1) { editError.textContent = 'Enter a whole-naira price.'; return; }
      if (!Number.isInteger(seats) || seats < Math.max(1, Number(editing.minSeats) || 0) || seats > 20) {
        editError.textContent = 'Enter a valid number of seats.'; return;
      }
      if (price !== Number(editing.price)) body.planPrice = price * 100;
      if (seats !== Number(editing.seats)) body.totalSeats = seats;
    }
    const description = editForm.description.value.trim();
    if (description !== (editing.description || '').trim()) body.description = description;
    if (!Object.keys(body).length) { closeDialog(editDialog); return; }
    run(editForm.querySelector('[type="submit"]'), editError,
      () => send(`/api/subscriptions/${encodeURIComponent(editing.id)}`, 'PATCH', body));
  });

  // ---- Login details / invite link (never kept in the page after saving or closing) ---------------
  const credDialog = document.querySelector('[data-credentials-dialog]');
  const credForm = credDialog.querySelector('[data-credentials-form]');
  const credError = credDialog.querySelector('[data-credentials-error]');
  const toggle = credDialog.querySelector('[data-toggle-password]');
  let credListing = null;

  function wipeCredentials() {
    credForm.reset();
    credForm.password.type = 'password';
    toggle.textContent = 'Show';
    toggle.setAttribute('aria-pressed', 'false');
  }
  const isLink = () => credListing && credListing.method === 'invite_link';
  function openCredentials(d) {
    credListing = d;
    wipeCredentials();
    credError.textContent = '';
    credDialog.querySelector('[data-credentials-name]').textContent = d.name;
    credDialog.querySelector('[data-credentials-title]').textContent = isLink() ? 'Invite link' : 'Login details';
    credDialog.querySelector('[data-cred-link]').hidden = !isLink();
    credDialog.querySelectorAll('[data-cred-login]').forEach((group) => { group.hidden = isLink(); });
    openDialog(credDialog);
  }
  credDialog.addEventListener('close', wipeCredentials);
  toggle.addEventListener('click', () => {
    const show = credForm.password.type === 'password';
    credForm.password.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
    toggle.setAttribute('aria-pressed', String(show));
  });

  credForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const body = {};
    // Only this listing's method's fields are sent (the server keeps only those too).
    const fields = isLink() ? ['inviteLink', 'instructions'] : ['username', 'password', 'instructions'];
    fields.forEach((field) => {
      const value = credForm[field].value;
      if (value.trim()) body[field] = field === 'password' ? value : value.trim();
    });
    if (isLink()) {
      if (!/^https:\/\//i.test(body.inviteLink || '')) {
        credError.textContent = 'Enter the invite link members should open (it must start with https://).';
        return;
      }
    } else if (!body.username || !body.password) {
      credError.textContent = 'Enter the account email or username and the password members will use.';
      return;
    }
    const button = credForm.querySelector('[type="submit"]');
    button.disabled = true;
    credError.textContent = '';
    send(`/api/subscriptions/${encodeURIComponent(credListing.id)}/credentials`, 'PUT', body)
      .then(() => {
        wipeCredentials();
        closeDialog(credDialog);
        window.location.reload();
      })
      .catch((error) => {
        credError.textContent = error.message;
        button.disabled = false;
      });
  });
})();

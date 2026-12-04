// A SplitRush case (/home/cases/:id) for its joiner or sharer. Data from GET /api/disputes/:id.
// The sharer's first reply uses /respond (stops the 48h automatic rule); later messages and the
// joiner's messages use /messages. Appeals go to /appeal. Decisions are made only by admins/the server.
(() => {
  const root = document.querySelector('[data-case]');
  if (!root || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, makeText, shortDateTime } = window.SplitRushDashboard;
  const id = root.dataset.disputeId;
  const role = root.dataset.viewerRole;
  const me = root.dataset.viewerId;
  const view = root.querySelector('[data-case-root]');
  const status = root.querySelector('[data-case-status]');
  const replyForm = root.querySelector('[data-case-reply]');
  const appealForm = root.querySelector('[data-case-appeal]');
  const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;
  const send = (url, body) => requestJson(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() }, body: JSON.stringify(body),
  });
  const el = (tag, className, children = []) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter(Boolean));
    return node;
  };
  const STATUS = {
    awaiting_sharer: 'Waiting for the host to respond', under_review: 'SplitRush is reviewing', awaiting_evidence: 'SplitRush asked for more information',
    decided: 'Decided', appealed: 'Appeal under review', closed: 'Closed', late_rejected: 'Received after the 48-hour window', opened: 'Opened',
  };
  const REASON = {
    no_access: 'Access never worked', access_stopped: 'Access stopped working', removed_by_sharer: 'Removed by the host',
    sharer_cancelled_subscription: 'The host cancelled the subscription', wrong_plan_or_service: 'Wrong plan or service', other_fulfilment_failure: 'Other access problem',
  };
  const DECISION = { full: 'Full refund', partial: 'Partial refund', none: 'No refund' };
  let data = null;

  function who(senderId) {
    if (senderId === me) return 'You';
    if (senderId === data.dispute.joiner_id) return 'Member';
    if (senderId === data.dispute.sharer_id) return 'Host';
    return 'SplitRush';
  }

  function render() {
    const d = data.dispute;
    const head = el('section', 'sub-card', [
      makeText('h2', 'sub-card__title', REASON[d.reason] || 'Access problem'),
      makeText('p', 'sub-case-status', STATUS[d.status] || d.status),
      makeText('p', 'sub-quote', d.description),
      el('dl', 'join-summary', [
        el('div', '', [makeText('dt', '', 'Opened'), makeText('dd', '', shortDateTime(d.opened_at))]),
        d.status === 'awaiting_sharer' ? el('div', '', [makeText('dt', '', 'Host must respond by'), makeText('dd', '', shortDateTime(d.response_deadline))]) : null,
      ]),
    ]);
    const decisions = (data.decisions || []).map((x) => el('section', 'sub-card', [
      makeText('h2', 'sub-card__title', `Decision: ${DECISION[x.decision] || x.decision}`),
      x.refund_amount > 0 ? makeText('p', '', `${naira(x.refund_amount)} refunded to the member's SplitRush wallet (${x.unfulfilled_hours} of ${x.total_hours} hours without access).`) : null,
      makeText('p', 'sub-quote', x.admin_reason),
      makeText('p', 'share-hint', shortDateTime(x.created_at)),
    ]));
    const messages = el('section', 'sub-card', [
      makeText('h2', 'sub-card__title', 'Messages'),
      (data.messages || []).length
        ? el('ol', 'sub-messages', data.messages.map((m) => el('li', m.sender_id === me ? 'is-mine' : '', [
          el('div', 'sub-messages__meta', [makeText('strong', '', who(m.sender_id)), makeText('time', '', shortDateTime(m.created_at))]),
          makeText('p', '', m.message),
        ])))
        : makeText('p', 'share-hint', 'No messages yet.'),
    ]);
    view.replaceChildren(head, ...decisions, messages);

    const closed = ['closed', 'late_rejected'].includes(d.status);
    replyForm.hidden = closed || role === 'admin';
    const firstSharerReply = role === 'sharer' && d.status === 'awaiting_sharer';
    replyForm.querySelector('[data-reply-title]').textContent = firstSharerReply ? 'Respond to this case' : 'Add a message';
    replyForm.querySelector('[data-reply-submit]').textContent = firstSharerReply ? 'Send response' : 'Send';
    const canAppeal = d.status === 'decided' && !d.appeal_requested_at && role !== 'admin'
      && d.resolved_at && Date.now() - new Date(d.resolved_at).getTime() < 72 * 3600 * 1000;
    appealForm.hidden = !canAppeal;
  }

  async function load() {
    try {
      data = await requestJson(`/api/disputes/${encodeURIComponent(id)}`);
      render();
    } catch (error) {
      view.replaceChildren(makeText('p', 'dashboard-empty', `Could not load this case. ${error.message}`));
    }
  }

  replyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = replyForm.querySelector('[data-reply-error]');
    const message = replyForm.message.value.trim();
    if (!message) { err.textContent = 'Write a message first.'; return; }
    const submit = replyForm.querySelector('[data-reply-submit]');
    submit.disabled = true;
    err.textContent = '';
    try {
      if (role === 'sharer' && data.dispute.status === 'awaiting_sharer') await send(`/api/disputes/${encodeURIComponent(id)}/respond`, { message });
      else await send(`/api/disputes/${encodeURIComponent(id)}/messages`, { message });
      replyForm.reset();
      status.textContent = 'Message sent.';
      await load();
    } catch (error) { err.textContent = error.message; } finally { submit.disabled = false; }
  });

  appealForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = appealForm.querySelector('[data-appeal-error]');
    const reason = appealForm.reason.value.trim();
    if (reason.length < 10) { err.textContent = 'Give a reason of at least 10 characters.'; return; }
    try {
      await send(`/api/disputes/${encodeURIComponent(id)}/appeal`, { reason });
      status.textContent = 'Appeal sent. A different admin will review it.';
      await load();
    } catch (error) { err.textContent = error.message; }
  });

  load();
})();

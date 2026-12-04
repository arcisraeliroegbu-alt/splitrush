// My subs (/home/subs). Cards are server-rendered (created, joined and bookmarked subscriptions);
// this only filters them by tab (?tab= deep link), toggles bookmarks through the existing
// PUT/DELETE /api/subscriptions/:id/bookmark, and shares a listing link.
(() => {
  const page = document.querySelector('[data-my-subs]');
  if (!page || !window.SplitRushDashboard) return;
  const { csrfToken } = window.SplitRushDashboard;

  const status = page.querySelector('[data-my-subs-status]');
  const tabs = [...page.querySelectorAll('[data-subs-tab]')];
  const cards = () => [...page.querySelectorAll('[data-subs-card]')];
  const empty = page.querySelector('[data-subs-empty]');
  const EMPTY = {
    all: ['You have not created or joined any subscriptions yet.', 'both'],
    created: ['You have not shared a subscription yet.', 'create'],
    joined: ['You have not joined any subscriptions yet.', 'explore'],
    renewal: ['Nothing to renew right now. Seats ending soon appear here.', 'explore'],
    payout: ['No earnings on hold right now. Paid seats on your shared plans appear here.', 'create'],
    bookmark: ['No bookmarks yet. Save offers you like while exploring.', 'explore'],
  };
  let current = 'all';

  function show(tab) {
    current = EMPTY[tab] ? tab : 'all';
    tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.subsTab === current)));
    let visible = 0;
    cards().forEach((card) => {
      const match = card.dataset.tabs.split(' ').includes(current);
      card.hidden = !match;
      if (match) visible += 1;
    });
    empty.hidden = visible > 0;
    const [text, action] = EMPTY[current];
    empty.querySelector('[data-subs-empty-text]').textContent = text;
    empty.querySelector('[data-subs-empty-explore]').hidden = action === 'create';
    empty.querySelector('[data-subs-empty-create]').hidden = action === 'explore';
  }

  tabs.forEach((t) => t.addEventListener('click', () => {
    show(t.dataset.subsTab);
    const url = new URL(window.location.href);
    if (current === 'all') url.searchParams.delete('tab'); else url.searchParams.set('tab', current);
    window.history.replaceState(null, '', url);
  }));

  function setCount(tab, delta) {
    const el = page.querySelector(`[data-subs-count="${tab}"]`);
    if (el) el.textContent = String(Math.max(0, Number(el.textContent) + delta));
  }

  page.addEventListener('click', async (event) => {
    const bookmark = event.target.closest('[data-bookmark]');
    if (bookmark) {
      const id = bookmark.dataset.bookmark;
      const saved = bookmark.getAttribute('aria-pressed') === 'true';
      bookmark.disabled = true;
      status.textContent = '';
      try {
        const response = await fetch(`/api/subscriptions/${encodeURIComponent(id)}/bookmark`, {
          method: saved ? 'DELETE' : 'PUT', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrfToken() },
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body.error || 'The bookmark could not be updated');
        }
        // Keep every card for this listing in step (it can appear as created/joined and bookmarked).
        page.querySelectorAll(`[data-bookmark="${CSS.escape(id)}"]`).forEach((b) => {
          b.setAttribute('aria-pressed', String(!saved));
          b.setAttribute('aria-label', saved ? 'Bookmark' : 'Remove bookmark');
        });
        if (saved) {
          const bookmarkCard = page.querySelector(`[data-tabs="bookmark"] [data-bookmark="${CSS.escape(id)}"]`);
          if (bookmarkCard) { bookmarkCard.closest('[data-subs-card]').remove(); setCount('bookmark', -1); show(current); }
          status.textContent = 'Removed from bookmarks.';
        } else {
          status.textContent = 'Saved to bookmarks. It appears under Bookmark the next time you open this page.';
        }
      } catch (error) { status.textContent = error.message; } finally { bookmark.disabled = false; }
      return;
    }
    const share = event.target.closest('[data-share]');
    if (share) {
      const url = `${window.location.origin}/subscriptions/${encodeURIComponent(share.dataset.share)}`;
      const title = `${share.dataset.shareName} on SplitRush`;
      try {
        if (navigator.share) { await navigator.share({ title, url }); return; }
        await navigator.clipboard.writeText(url);
        status.textContent = 'Link copied.';
      } catch (error) {
        if (error && error.name === 'AbortError') return;      // the person closed the share sheet
        status.textContent = `Copy this link: ${url}`;
      }
    }
  });

  // ---- Joined seats: countdown, access details -------------------------------------------------------
  // The server decides each card's state (data-state) and sends its own clock (data-server-now);
  // this only keeps the countdown moving from that clock. Login details and invite links are fetched
  // on demand from GET /api/memberships/:id/credentials, which refuses anyone but the paying member
  // and anything at or past the seat's end date. Nothing is cached, stored or logged.
  const { requestJson, makeText } = window.SplitRushDashboard;
  const skew = (Date.parse(page.dataset.serverNow) || Date.now()) - Date.now();
  const now = () => Date.now() + skew;
  const HIDE_AFTER_MS = 60000;
  const memberCards = () => [...page.querySelectorAll('[data-member-card]')];
  const cardStatus = (card, text, tone) => {
    const el = card.querySelector('[data-card-status]');
    el.textContent = text;
    if (tone) el.dataset.state = tone; else delete el.dataset.state;
  };
  const timeLeft = (ms) => {
    const t = Math.max(0, Math.floor(ms / 1000)); const d = Math.floor(t / 86400); const h = Math.floor((t % 86400) / 3600); const m = Math.floor((t % 3600) / 60);
    return d > 0 ? `${d}d ${h}h left` : (h > 0 ? `${h}h ${m}m left` : (m > 0 ? `${m}m left` : "under 1m left"));
  };

  // When the countdown reaches the end date the card locks itself; the API already refuses access
  // from that moment, so this only keeps the screen honest without a reload.
  function lockCard(card) {
    if (card.dataset.state === 'expired') return;
    card.dataset.state = 'expired';
    card.classList.remove('is-active');
    card.classList.add('is-expired');
    const access = card.querySelector('[data-access]');
    if (access) { wipeSecrets(card); access.remove(); }
    const badge = card.querySelector('[data-state-badge]');
    if (badge) {
      badge.classList.remove('dashboard-tag--active');
      badge.classList.add('dashboard-tag--cancelled');
      badge.lastChild.textContent = 'Expired';
    }
    const left = card.querySelector('[data-time-left]');
    if (left) left.remove();
    const locked = card.querySelector('[data-locked]');
    if (locked) locked.hidden = false;
    const tabs = card.dataset.tabs.split(' ');
    if (!tabs.includes('renewal')) { card.dataset.tabs = `${card.dataset.tabs} renewal`; setCount('renewal', 1); }
  }

  function tick() {
    memberCards().forEach((card) => {
      const start = Date.parse(card.dataset.start); const end = Date.parse(card.dataset.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return;
      const t = now();
      const pct = card.dataset.state === 'expired' || end <= start ? 100 : Math.max(0, Math.min(100, Math.floor(((t - start) / (end - start)) * 100)));
      const label = card.querySelector('[data-elapsed-label]');
      const bar = card.querySelector('[data-elapsed-bar]');
      const track = card.querySelector('[data-elapsed-track]');
      if (label) label.textContent = `${pct}% elapsed`;
      if (bar) bar.style.width = `${pct}%`;
      if (track) track.setAttribute('aria-valuenow', String(pct));
      if (card.dataset.state !== 'active') return;
      if (t >= end) { lockCard(card); return; }
      const text = card.querySelector('[data-time-left-text]');
      if (text) text.textContent = timeLeft(end - t);
    });
  }

  async function copy(text, card, done) {
    try {
      await navigator.clipboard.writeText(text);
      cardStatus(card, done, 'success');
      return true;
    } catch {
      return false;
    }
  }

  const fetchAccess = (card) => requestJson(`/api/memberships/${encodeURIComponent(card.dataset.membershipId)}/credentials`);
  // A refusal after the end date means the seat has just expired: lock the card.
  function accessFailed(card, error) {
    if (Date.parse(card.dataset.end) <= now()) { lockCard(card); cardStatus(card, 'This subscription has expired, so its access details are locked.', 'error'); return; }
    cardStatus(card, error.message || 'Access details could not be loaded. Try again.', 'error');
  }
  const safeLink = (value) => {
    try { const u = new URL(value); return u.protocol === 'https:' ? u.href : null; } catch { return null; }
  };

  const hideTimers = new WeakMap();
  function wipeSecrets(card) {
    window.clearTimeout(hideTimers.get(card));
    const box = card.querySelector('[data-creds]');
    if (box) { box.replaceChildren(); box.hidden = true; }
    const fallback = card.querySelector('[data-link-fallback]');
    if (fallback) { fallback.replaceChildren(); fallback.hidden = true; }
    const reveal = card.querySelector('[data-reveal-login]');
    if (reveal) { reveal.hidden = false; reveal.disabled = false; }
  }
  const scheduleWipe = (card) => {
    window.clearTimeout(hideTimers.get(card));
    hideTimers.set(card, window.setTimeout(() => wipeSecrets(card), HIDE_AFTER_MS));
  };

  function credRow(card, label, value, secret) {
    const row = document.createElement('div');
    row.className = 'subs-creds__row';
    const text = document.createElement('div');
    text.className = 'subs-creds__text';
    const valueEl = makeText('span', 'subs-creds__value', secret ? '••••••••••' : value);
    text.append(makeText('span', 'subs-creds__label', label), valueEl);
    const actions = document.createElement('div');
    actions.className = 'subs-creds__actions';
    if (secret) {
      const toggle = makeText('button', 'subs-creds__btn', 'Show');
      toggle.type = 'button';
      toggle.setAttribute('aria-pressed', 'false');
      toggle.setAttribute('aria-label', `Show ${label.toLowerCase()}`);
      toggle.addEventListener('click', () => {
        const showing = toggle.getAttribute('aria-pressed') === 'true';
        valueEl.textContent = showing ? '••••••••••' : value;
        toggle.textContent = showing ? 'Show' : 'Hide';
        toggle.setAttribute('aria-pressed', String(!showing));
        toggle.setAttribute('aria-label', `${showing ? 'Show' : 'Hide'} ${label.toLowerCase()}`);
      });
      actions.append(toggle);
    }
    const copyBtn = makeText('button', 'subs-creds__btn', 'Copy');
    copyBtn.type = 'button';
    copyBtn.setAttribute('aria-label', `Copy ${label.toLowerCase()}`);
    copyBtn.addEventListener('click', async () => {
      if (!(await copy(value, card, `${label} copied.`))) cardStatus(card, 'Copy is not available in this browser. Press Show and copy it by hand.', 'error');
    });
    actions.append(copyBtn);
    row.append(text, actions);
    return row;
  }

  async function revealLogin(card, button) {
    button.disabled = true;
    cardStatus(card, 'Loading your login details…');
    try {
      const access = await fetchAccess(card);
      const box = card.querySelector('[data-creds]');
      const rows = [];
      if (access.username) rows.push(credRow(card, 'Email or username', access.username, false));
      if (access.password) rows.push(credRow(card, 'Password', access.password, true));
      if (access.instructions) rows.push(makeText('p', 'subs-creds__note', access.instructions));
      const hide = makeText('button', 'subs-creds__hide', 'Hide login details');
      hide.type = 'button';
      hide.addEventListener('click', () => wipeSecrets(card));
      box.replaceChildren(...rows, makeText('p', 'subs-creds__hint', 'Hidden again in 1 minute. Do not change the password or profile settings.'), hide);
      box.hidden = false;
      button.hidden = true;
      cardStatus(card, '');
      scheduleWipe(card);
    } catch (error) {
      button.disabled = false;
      accessFailed(card, error);
    }
  }

  // Opened in a tab created during the click (so pop-up blockers allow it), then pointed at the
  // verified https link with no way back to this page (opener cleared, no referrer).
  async function openLink(card, button) {
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    button.disabled = true;
    cardStatus(card, 'Opening your invite link…');
    try {
      const link = safeLink((await fetchAccess(card)).inviteLink);
      if (!link) throw new Error('Your host has not added a valid invite link yet. Contact support if this continues.');
      if (tab) { tab.location.replace(link); cardStatus(card, 'Invite link opened in a new tab.', 'success'); } else showFallback(card, link, 'Your browser blocked the new tab. Open the link here:');
    } catch (error) {
      if (tab) tab.close();
      accessFailed(card, error);
    } finally { button.disabled = false; }
  }

  async function copyLink(card, button) {
    button.disabled = true;
    try {
      const link = safeLink((await fetchAccess(card)).inviteLink);
      if (!link) throw new Error('Your host has not added a valid invite link yet. Contact support if this continues.');
      if (!(await copy(link, card, 'Invite link copied.'))) showFallback(card, link, 'Copy is not available here. Select the link to copy it:');
    } catch (error) {
      accessFailed(card, error);
    } finally { button.disabled = false; }
  }

  function showFallback(card, link, text) {
    const box = card.querySelector('[data-link-fallback]');
    const a = makeText('a', 'subs-access__link', link);
    Object.assign(a, { href: link, target: '_blank', rel: 'noopener noreferrer' });
    box.replaceChildren(makeText('span', '', text), a);
    box.hidden = false;
    cardStatus(card, '');
    scheduleWipe(card);
  }

  page.addEventListener('click', (event) => {
    const card = event.target.closest('[data-member-card]');
    if (!card || card.dataset.state !== 'active') return;
    const reveal = event.target.closest('[data-reveal-login]');
    if (reveal) { revealLogin(card, reveal); return; }
    const open = event.target.closest('[data-open-link]');
    if (open) { openLink(card, open); return; }
    const copyButton = event.target.closest('[data-copy-link]');
    if (copyButton) copyLink(card, copyButton);
  });
  // Leaving the tab clears anything on screen.
  document.addEventListener('visibilitychange', () => { if (document.hidden) memberCards().forEach(wipeSecrets); });

  tick();
  window.setInterval(tick, 30000);

  const initial = new URL(window.location.href).searchParams.get('tab');
  show(initial || 'all');
})();

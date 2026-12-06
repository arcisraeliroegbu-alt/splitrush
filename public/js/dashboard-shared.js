// Shared helpers for signed-in dashboard pages (Home, Explore subs, My subs, Transactions).
// Exposes window.SplitRushDashboard and wires the header (logo fallback, logout).
(() => {

  const normalize = (value) => String(value || '').trim().toLowerCase();
  const csrfToken = () => document.cookie.split('; ').find((row) => row.startsWith('csrf_token='))?.split('=')[1] || '';

  async function requestJson(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: { Accept: 'application/json', ...(options.headers || {}) },
    });
    const body = await response.json().catch(() => null);
    // Signed in but the email isn't verified yet: go and verify, then come back here.
    if (response.status === 403 && body && body.code === 'EMAIL_NOT_VERIFIED') {
      const here = window.location.pathname + window.location.search;
      window.location.assign(`/home/verify-email?next=${encodeURIComponent(here)}`);
    }
    const message = body && (
      typeof body.message === 'string'
        ? body.message
        : body.message && body.message.error
    );
    if (!response.ok) throw new Error(message || (body && body.error) || `Request failed (${response.status})`);
    return body;
  }

  function makeText(tag, className, value) {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = value;
    return element;
  }

  function formatMoney(amount, currency = 'NGN') {
    const value = Number(amount) / 100;
    if (!Number.isFinite(value)) return 'Unavailable';
    const formatted = new Intl.NumberFormat('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
    return `${currency === 'NGN' ? '₦' : `${currency} `}${formatted}`;
  }

  // Plan card: the same markup and classes as the landing page (views/partials/plan-card.ejs),
  // styled by the shared rules in components.css. Numbers (seatsLeft, filledPct, discountPct,
  // hostBadge, periodSuffix…) come from the server via toOffer() in GET /api/subscriptions.
  const naira = (kobo) => `₦${Math.round(Number(kobo) / 100).toLocaleString('en-NG')}`;
  const ICON_TAG = '<svg class="ico-tag" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.6"/></svg>';
  const ICON_FLAME = '<svg class="ico-flame" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>';
  // Static SVG strings only; every database value below is set with textContent.
  const withIcon = (tag, className, icon, text) => {
    const element = document.createElement(tag);
    element.className = className;
    element.innerHTML = icon;
    element.append(text);
    return element;
  };

  function makeTile(offer) {
    const letter = String(offer.service_name || offer.title || '?').charAt(0).toUpperCase();
    const tile = makeText('span', 'tile', letter);
    tile.setAttribute('aria-hidden', 'true');
    if (!offer.logo_path) return tile;
    const logoTile = document.createElement('span');
    logoTile.className = 'tile tile--logo';
    logoTile.setAttribute('aria-hidden', 'true');
    const image = document.createElement('img');
    image.src = offer.logo_path;
    image.alt = '';
    image.loading = 'lazy';
    image.addEventListener('error', () => logoTile.replaceWith(tile), { once: true });
    logoTile.append(image);
    return logoTile;
  }

  function makeOfferCard(offer, index) {
    const total = Number(offer.seatsTotal) || 0;
    const left = Number(offer.seatsLeft) || 0;
    const card = document.createElement('article');
    card.className = 'card';
    card.style.setProperty('--i', String(index % 9));

    if (offer.hostBadge) {
      const badge = document.createElement('span');
      badge.className = 'badge card__badge';
      if (offer.hostBadgeIcon) {
        const icon = document.createElement('img');
        icon.className = 'card__badge-icon';
        icon.src = offer.hostBadgeIcon;   // server-chosen static path (/images/badges/…)
        icon.alt = '';
        icon.width = 16;
        icon.height = 13;
        badge.append(icon);
      }
      badge.append(offer.hostBadge);
      card.append(badge);
    }

    const top = document.createElement('div');
    top.className = 'card__top';
    const name = document.createElement('div');
    name.className = 'card__name';
    name.append(makeText('h3', '', offer.service_name || offer.title || 'Subscription'));
    const planLine = offer.plan_name || offer.title;
    if (planLine) name.append(makeText('p', 'card__plan', planLine));
    top.append(makeTile(offer), name);

    const price = document.createElement('div');
    price.className = 'price';
    const main = document.createElement('span');
    main.className = 'price__main';
    main.append(makeText('strong', '', naira(offer.plan_price)));
    if (offer.periodSuffix) main.append(makeText('span', 'price__per', offer.periodSuffix));
    if (offer.original) main.append(makeText('s', '', naira(offer.original)));
    price.append(main);
    if (offer.discountPct > 0) price.append(withIcon('em', 'price__off', ICON_TAG, `${offer.discountPct}% off`));

    const seats = document.createElement('div');
    seats.className = 'seats';
    const row = document.createElement('div');
    row.className = 'seats__row';
    row.append(makeText('span', 'seats__left', left < 1 ? 'Full' : `${left} of ${total} ${total === 1 ? 'seat' : 'seats'} left`));
    if (left === 1 || left === 2) row.append(withIcon('span', 'hot', ICON_FLAME, left === 1 ? 'Last seat' : 'Filling fast'));
    const line = document.createElement('span');
    line.className = 'seats__line';
    line.setAttribute('role', 'img');
    line.setAttribute('aria-label', `${Number(offer.seatsTaken) || 0} of ${total} seats taken`);
    const fill = document.createElement('span');
    fill.className = 'seats__fill';
    fill.style.width = `${Number(offer.filledPct) || 0}%`;
    line.append(fill);
    seats.append(row, line);

    // Opens the join modal (join-checkout.js listens for [data-join-id] clicks anywhere on the page).
    const join = makeText('button', 'btn btn--primary btn--block', left < 1 ? 'Full' : 'Join now');
    join.type = 'button';
    join.dataset.joinId = offer.id;
    join.disabled = left < 1;
    card.append(top, price, seats, join);
    return card;
  }

  // A joined subscription (GET /api/memberships row): logo tile, name, status and access dates.
  const LIVE_MEMBERSHIP = ['pending_invitation', 'active', 'disputed'];
  const isLiveMembership = (membership) => LIVE_MEMBERSHIP.includes(String(membership.status));
  const shortDate = (value) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  // The joiner-facing status is computed on the server (status_key / statusKey) so every screen agrees.
  const STATUS_KEYS = {
    waiting: ['Waiting for access', 'pending'], overdue: ['Access overdue', 'cancelled'],
    access_ready: ['Access ready', 'active'], active: ['Active', 'active'], fixed: ['Fixed? Please confirm', 'pending'],
    problem: ['Problem reported', 'pending'], fix_overdue: ['Not fixed in 24h', 'cancelled'], in_review: ['In review', 'pending'],
    ending_soon: ['Ending soon', 'pending'], ended: ['Ended', 'expired'], completed: ['Completed', 'expired'],
    refunded: ['Refunded', 'cancelled'], cancelled: ['Cancelled', 'cancelled'], left: ['Left', 'cancelled'],
  };
  function statusTag(key) {
    const [label, tone] = STATUS_KEYS[key] || [String(key || '').replace(/_/g, ' '), ''];
    return makeText('span', `dashboard-tag${tone ? ` dashboard-tag--${tone}` : ''}`, label);
  }
  const NEXT_STEP = {
    waiting: (m) => `Access due by ${shortDateTime(m.invitation_deadline)}`,
    overdue: () => 'Deadline missed: you can cancel for a full refund',
    access_ready: () => 'Check your access and tell us if it works',
    fixed: () => 'The host says it is fixed: please confirm',
    problem: () => 'The host is fixing your access',
    fix_overdue: () => 'Choose what to do next',
    in_review: () => 'SplitRush is reviewing your case',
  };
  const shortDateTime = (value) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  };

  function makeMembershipRow(membership) {
    const live = isLiveMembership(membership);
    const key = membership.status_key || 'active';
    const row = document.createElement('article');
    row.className = 'dashboard-sub-row';
    const info = document.createElement('div');
    info.className = 'dashboard-sub-row__info';
    info.append(makeText('h3', '', membership.service_name || membership.title || 'Subscription'));
    if (membership.service_name && membership.title && membership.title !== membership.service_name) {
      info.append(makeText('p', 'dashboard-sub-row__plan', membership.title));
    }
    const meta = document.createElement('p');
    meta.className = 'dashboard-sub-row__meta';
    meta.append(statusTag(key));
    const next = NEXT_STEP[key] ? NEXT_STEP[key](membership) : '';
    const date = membership.delivered_at || !live ? shortDate(live ? membership.end_date : (membership.cancelled_at || membership.end_date)) : '';
    if (next) meta.append(makeText('span', 'dashboard-sub-row__date', next));
    else if (date) meta.append(makeText('span', 'dashboard-sub-row__date', `${live ? 'Until' : 'Ended'} ${date}`));
    info.append(meta);
    const link = makeText('a', 'dashboard-sub-row__link', 'View');
    link.href = `/home/subs/${encodeURIComponent(membership.id)}`;
    link.setAttribute('aria-label', `View ${membership.service_name || membership.title || 'subscription'}`);
    row.append(makeTile(membership), info, link);
    return row;
  }

  // A wallet transaction (GET /api/wallet → transactions; amounts are positive kobo, the type gives
  // the direction). Home shows the compact row; the Transactions page passes { detailed: true }.
  const DEBIT_TYPES = new Set(['seat_payment', 'withdrawal', 'platform_fee', 'debt_recovery', 'earning_deduction']);
  const isDebit = (tx) => DEBIT_TYPES.has(tx.type);
  function transactionTitle(tx) {
    const service = tx.service_name;
    switch (tx.type) {
      case 'funding': return 'Funded wallet';
      case 'seat_payment': return service ? `Subscribed to ${service}` : 'Subscription payment';
      case 'refund': return service ? `Refund for ${service}` : 'Refund to wallet';
      case 'earning_pending': return service ? `Earning on hold: ${service}` : 'Earning on hold';
      case 'earning_available': return service ? `Earning released: ${service}` : 'Earning released';
      case 'earning_deduction': return service ? `Refund taken from earning: ${service}` : 'Refund taken from earning';
      case 'debt_recovery': return 'Amount owed recovered';
      case 'withdrawal': return 'Withdrawal';
      case 'withdrawal_reversal': return 'Withdrawal returned';
      case 'platform_fee': return 'Platform fee';
      default: return tx.description || 'Wallet transaction';
    }
  }
  const TX_STATUS_TONE = { successful: 'active', pending: 'pending', failed: 'cancelled', reversed: 'cancelled' };
  const ARROW_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M6 14l6 6 6-6"/></svg>';
  const ARROW_UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M6 10l6-6 6 6"/></svg>';

  function makeTransactionRow(tx, { detailed = false } = {}) {
    const debit = isDebit(tx);
    const status = String(tx.status || 'successful');
    const settled = status === 'successful' || status === 'pending';
    const row = document.createElement('li');
    row.className = `dashboard-tx__row ${debit ? 'is-debit' : 'is-credit'}${status === 'pending' ? ' is-pending' : ''}${settled ? '' : ' is-void'}`;
    const icon = document.createElement('span');
    icon.className = 'dashboard-tx__icon';
    icon.innerHTML = debit ? ARROW_DOWN : ARROW_UP;    // static markup only, no data
    const info = document.createElement('div');
    info.className = 'dashboard-tx__info';
    const title = transactionTitle(tx);
    info.append(makeText('strong', 'dashboard-tx__title', title));
    const created = new Date(tx.created_at);
    const meta = document.createElement('span');
    meta.className = 'dashboard-tx__date';
    if (detailed) {
      meta.append(makeText('span', 'dashboard-tx__kind', (debit ? 'Debit' : 'Credit') + (tx.balance_type === 'earnings' ? ' · Earnings' : '')));
      const when = Number.isNaN(created.getTime()) ? '' : created.toLocaleString('en-NG', {
        day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
      });
      if (when) {
        const time = makeText('time', '', when);
        time.dateTime = created.toISOString();
        meta.append(time);
      }
      const tone = TX_STATUS_TONE[status];
      meta.append(makeText('span', `dashboard-tag${tone ? ` dashboard-tag--${tone}` : ''}`, status));
      if (tx.description && tx.description !== title) info.append(makeText('span', 'dashboard-tx__desc', tx.description));
    } else {
      meta.append(created.toLocaleDateString('en-NG', { month: 'short', day: 'numeric' }));
      if (status !== 'successful') meta.append(makeText('span', 'dashboard-tx__status', status));
    }
    info.append(meta);
    const amount = makeText('span', 'dashboard-tx__amount', `${debit ? '−' : '+'}${formatMoney(tx.amount, tx.currency).replace(/\.00$/, '')}`);
    amount.setAttribute('aria-label', `${debit ? 'Debit' : 'Credit'} ${formatMoney(tx.amount, tx.currency)}${settled ? '' : `, ${status}`}`);
    row.append(icon, info, amount);
    return row;
  }

  function fillOffers(target, items, emptyMessage) {
    target.replaceChildren();
    if (!items.length) {
      target.append(makeText('p', 'dashboard-empty', emptyMessage));
      return;
    }
    items.forEach((offer, index) => target.append(makeOfferCard(offer, index)));
  }

  // Header: brand logo with text fallback.
  const dashboardLogo = document.querySelector('[data-dashboard-logo]');
  const dashboardLogoFallback = document.querySelector('[data-dashboard-logo-fallback]');
  if (dashboardLogo && dashboardLogoFallback) {
    const showLogo = () => {
      dashboardLogo.hidden = false;
      dashboardLogoFallback.hidden = true;
    };
    const showFallback = () => {
      dashboardLogo.hidden = true;
      dashboardLogoFallback.hidden = false;
    };
    dashboardLogo.addEventListener('load', showLogo, { once: true });
    dashboardLogo.addEventListener('error', showFallback, { once: true });
    if (dashboardLogo.complete) {
      dashboardLogo.naturalWidth > 0 ? showLogo() : showFallback();
    }
  }

  // Header: log out.
  const logoutButton = document.querySelector('[data-logout]');
  if (logoutButton) {
    logoutButton.addEventListener('click', async () => {
      logoutButton.disabled = true;
      try {
        await requestJson('/api/auth/logout', {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken() },
        });
        window.location.assign('/');
      } catch (error) {
        const status = document.querySelector('[data-wallet-status]') || document.querySelector('[data-offers-status]');
        if (status) status.textContent = error.message;
        logoutButton.disabled = false;
      }
    });
  }

  // Header: notifications bell (GET /api/notifications; links are built by the server from our own ids).
  const notifRoot = document.querySelector('[data-notifications]');
  if (notifRoot) {
    const toggle = notifRoot.querySelector('[data-notif-toggle]');
    const panel = notifRoot.querySelector('[data-notif-panel]');
    const list = notifRoot.querySelector('[data-notif-list]');
    const count = notifRoot.querySelector('[data-notif-count]');
    const markRead = (ids) => requestJson('/api/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
      body: JSON.stringify(ids ? { ids } : {}),
    });
    const ago = (value) => {
      const minutes = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 60000));
      if (minutes < 60) return `${minutes || 1}m ago`;
      if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
      return shortDate(value);
    };
    function renderNotifications(data) {
      count.hidden = !data.unread;
      count.textContent = data.unread > 9 ? '9+' : String(data.unread);
      toggle.setAttribute('aria-label', data.unread ? `Notifications, ${data.unread} unread` : 'Notifications');
      list.replaceChildren();
      if (!data.items.length) {
        list.append(makeText('li', 'notif__empty', 'Nothing yet. We will tell you about payments, access and earnings here.'));
        return;
      }
      data.items.forEach((item) => {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.className = `notif__item${item.readAt ? '' : ' is-unread'}`;
        a.href = item.link;
        a.append(makeText('span', 'notif__message', item.message), makeText('span', 'notif__time', ago(item.createdAt)));
        a.addEventListener('click', () => { if (!item.readAt) markRead([item.id]).catch(() => {}); });
        li.append(a);
        list.append(li);
      });
    }
    async function loadNotifications() {
      try { renderNotifications(await requestJson('/api/notifications')); } catch (error) {
        list.replaceChildren(makeText('li', 'notif__empty', 'Notifications could not be loaded.'));
      }
    }
    const close = () => { panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); };
    toggle.addEventListener('click', () => {
      const open = panel.hidden;
      panel.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      if (open) loadNotifications();
    });
    notifRoot.querySelector('[data-notif-read-all]').addEventListener('click', async () => {
      try { await markRead(null); await loadNotifications(); } catch { /* keep the list as is */ }
    });
    document.addEventListener('click', (event) => { if (!notifRoot.contains(event.target)) close(); });
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !panel.hidden) { close(); toggle.focus(); } });
    loadNotifications();
  }

  window.SplitRushDashboard = {
    normalize, csrfToken, requestJson, makeText, formatMoney, makeOfferCard, fillOffers,
    makeMembershipRow, isLiveMembership, makeTransactionRow, isDebit, statusTag, shortDate, shortDateTime, makeTile,
  };
})();

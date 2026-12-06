// Join checkout modal (landing, listing, Home and My subs pages).
// Steps: details -> summary (terms) -> payment -> bank transfer -> success.
// Every amount comes from the server; the browser never sends a price, and nothing here can mark a
// payment as paid. Signed-out visitors are sent to log in and brought back to the same listing.
(() => {
  const dialog = document.querySelector('[data-join-checkout]');
  if (!dialog) return;

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const PENDING_JOIN_KEY = 'splitrush:pending-join';
  const LIVE_MEMBERSHIP = ['pending_invitation', 'active', 'disputed'];
  const PERIOD_SHORT = { monthly: '/mo', '30_days': '/mo', quarterly: '/3 mo', yearly: '/yr', one_time: '' };
  const PERIOD_LONG = { monthly: 'Monthly', '30_days': 'Every 30 days', quarterly: 'Every 3 months', yearly: 'Yearly', one_time: 'One-time' };
  const POLL_MS = 5000;

  const q = (selector) => dialog.querySelector(selector);
  const frame = q('.join-sheet__frame');
  const status = q('[data-join-status]');
  const footer = q('[data-join-footer]');
  const primary = q('[data-join-primary]');
  const secondary = q('[data-join-secondary]');
  const backButton = q('[data-join-back]');
  const terms = q('[data-join-terms]');
  const fundingPanel = q('[data-wallet-funding-panel]');

  const state = {
    listing: null, me: null, wallet: null, member: false, step: null, history: [],
    method: null, payment: null, busy: false, pollTimer: null, countdownTimer: null,
  };

  // ---- helpers ----------------------------------------------------------------------------------
  class HttpError extends Error {
    constructor(message, statusCode) { super(message); this.status = statusCode; }
  }
  const csrf = () => document.cookie.split('; ').find((row) => row.startsWith('csrf_token='))?.split('=')[1] || '';
  async function requestJson(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: { Accept: 'application/json', ...(options.headers || {}) },
    });
    const body = await response.json().catch(() => ({}));
    // Signed in but the email isn't verified yet: go and verify, then come back here.
    if (response.status === 403 && body && body.code === 'EMAIL_NOT_VERIFIED') {
      const here = window.location.pathname + window.location.search;
      window.location.assign(`/home/verify-email?next=${encodeURIComponent(here)}`);
    }
    if (!response.ok) {
      const message = typeof body.message === 'string' ? body.message : body.message?.error;
      throw new HttpError(message || body.error || `Request failed (${response.status})`, response.status);
    }
    return body;
  }
  const send = (url, method, body, idempotent = false) => requestJson(url, {
    method,
    headers: {
      'X-CSRF-Token': csrf(),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(idempotent ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const naira = (kobo) => {
    const value = Number(kobo) / 100;
    const whole = Number.isInteger(value);
    return `₦${value.toLocaleString('en-NG', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
  };
  const date = (value) => new Date(value).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
  const setText = (selector, value) => { q(selector).textContent = value; };
  const show = (selector, visible) => { q(selector).hidden = !visible; };
  const store = {
    set(id) { try { window.sessionStorage.setItem(PENDING_JOIN_KEY, id); } catch { /* unavailable */ } },
    clear() { try { window.sessionStorage.removeItem(PENDING_JOIN_KEY); } catch { /* unavailable */ } },
  };
  function setStatus(message, tone) {
    status.textContent = message || '';
    if (tone) status.dataset.state = tone;
    else delete status.dataset.state;
  }
  function stopTimers() {
    window.clearInterval(state.pollTimer);
    window.clearInterval(state.countdownTimer);
    state.pollTimer = null;
    state.countdownTimer = null;
  }
  const total = () => Number(state.listing.checkout.total);
  const seatsLeft = () => Math.max(0, Number(state.listing.available_seats) || 0);

  // ---- steps -----------------------------------------------------------------------------------
  const STEP_TITLES = { details: 'Subscription details', summary: 'Review', payment: 'Payment', transfer: 'Complete payment', success: '' };

  function goTo(step, { push = true } = {}) {
    if (push && state.step && state.step !== step) state.history.push(state.step);
    state.step = step;
    frame.dataset.step = step;
    dialog.querySelectorAll('[data-join-step]').forEach((section) => {
      section.hidden = section.dataset.joinStep !== step;
    });
    setText('[data-join-bar-title]', STEP_TITLES[step]);
    backButton.hidden = !state.history.length || step === 'transfer' || step === 'success';
    const onDetails = step === 'details' && Boolean(state.me);
    show('[data-join-bookmark]', onDetails);
    show('[data-join-share]', step === 'details');
    setStatus('');
    renderFooter();
    q('.join-sheet__body').scrollTop = 0;
  }

  function renderFooter() {
    const { step, listing } = state;
    footer.hidden = !listing;
    secondary.hidden = true;
    primary.disabled = false;
    if (!listing) return;
    const manual = listing.approval_mode === 'manual';
    if (step === 'details') {
      primary.textContent = 'Join';
      primary.disabled = seatsLeft() < 1 || state.member || state.own;
    } else if (step === 'summary') {
      primary.textContent = manual ? 'Request to join' : 'Proceed to payment';
      primary.disabled = !terms.checked;
    } else if (step === 'payment') {
      primary.textContent = `Pay ${naira(total())}`;
      primary.disabled = !methodReady();
    } else if (step === 'transfer') {
      primary.textContent = "I've sent it";
      secondary.textContent = 'Cancel';
      secondary.hidden = false;
    } else if (step === 'success') {
      primary.textContent = state.membershipId ? 'View my subscription' : 'Go to your dashboard';
      secondary.textContent = 'Close';
      secondary.hidden = false;
    }
    if (state.busy) primary.disabled = true;
  }

  // ---- details ---------------------------------------------------------------------------------
  function renderDetails() {
    const l = state.listing;
    const logo = q('[data-join-logo]');
    logo.replaceChildren();
    if (l.logo_path) {
      const image = document.createElement('img');
      image.src = l.logo_path;
      image.alt = '';
      logo.append(image);
    } else {
      logo.textContent = String(l.service_name || l.title || '?').charAt(0).toUpperCase();
    }
    const period = PERIOD_SHORT[l.billing_period] ?? '/mo';
    setText('[data-join-title]', l.service_name || l.title);
    setText('[data-join-plan]', [l.plan_name, l.title].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' · '));
    setText('[data-join-price]', naira(l.plan_price));
    setText('[data-join-period]', period);

    const description = String(l.description || '').trim();
    show('[data-join-desc-wrap]', Boolean(description));
    setText('[data-join-desc]', description);
    q('[data-join-desc]').classList.add('is-clamped');
    show('[data-join-desc-toggle]', description.length > 140);
    setText('[data-join-desc-toggle]', 'See more');

    const original = Number(l.original_price || 0);
    const price = Number(l.plan_price);
    const savings = original > price;
    show('[data-join-savings]', savings);
    if (savings) {
      setText('[data-join-savings-title]', `You save ${Math.round(((original - price) / original) * 100)}% on this plan`);
      setText('[data-join-savings-text]', `Full price ${naira(original)}${period}, you pay just ${naira(price)}${period}`);
    }

    setText('[data-join-host-initial]', String(l.host_name || 'H').charAt(0).toUpperCase());
    setText('[data-join-host]', l.host_name || 'Marketplace host');
    show('[data-join-host-verified]', l.verification_status === 'verified');

    const totalSeats = Math.max(0, Number(l.total_seats) || 0);
    const left = seatsLeft();
    const filled = Math.max(0, totalSeats - left);
    const until = new Date(Date.now() + (Number(l.duration_days) || 30) * 86400000);
    setText('[data-join-stat-price]', `${naira(price)}${period}`);
    setText('[data-join-stat-total]', String(totalSeats));
    setText('[data-join-stat-filled]', `${filled}/${totalSeats}`);
    setText('[data-join-stat-left]', String(left));
    setText('[data-join-stat-listed]', date(l.created_at));
    setText('[data-join-stat-until]', date(until));
    setText('[data-join-capacity-label]', left === 1 ? 'Last seat left' : `${left} seat${left === 1 ? '' : 's'} left`);
    q('[data-join-capacity-label]').classList.toggle('is-urgent', left <= 1);
    q('[data-join-capacity-fill]').style.width = `${totalSeats ? Math.round((filled / totalSeats) * 100) : 0}%`;

    const initials = Array.isArray(l.member_initials) ? l.member_initials.filter(Boolean) : [];
    show('[data-join-members]', filled > 0);
    q('[data-join-member-avatars]').replaceChildren(...initials.slice(0, 4).map((initial) => {
      const avatar = document.createElement('span');
      avatar.textContent = String(initial).toUpperCase();
      return avatar;
    }));
    setText('[data-join-member-count]', `${filled} member${filled === 1 ? '' : 's'} sharing this plan`);

    const rules = [{
      credentials: 'Access is shared with login details from the host. Do not change the password or profile settings.',
      invite_link: 'You get the host’s invite link on SplitRush as soon as your payment is verified. Open it to join their plan.',
    }[l.sharing_method] || 'The host sends you an invitation to their plan. Accept it within 24 hours of receiving it.'];
    [l.sharing_rules, l.plan_restrictions].forEach((text) => String(text || '').split(/\n+/)
      .map((line) => line.trim()).filter(Boolean).forEach((line) => rules.push(line)));
    q('[data-join-rules-list]').replaceChildren(...rules.map((rule) => {
      const item = document.createElement('li');
      item.textContent = rule;
      return item;
    }));
    show('[data-join-rules]', true);

    let notice = '';
    if (state.own) notice = 'This is your own listing.';
    else if (state.member) notice = 'You already have a seat on this subscription. Manage it from your dashboard.';
    else if (left < 1) notice = 'This subscription is full right now.';
    setText('[data-join-notice]', notice);
    show('[data-join-notice]', Boolean(notice));
  }

  // ---- summary ---------------------------------------------------------------------------------
  function renderSummary() {
    const l = state.listing;
    const service = l.service_name || 'the subscription provider';
    setText('[data-join-summary-title]', `Join ${l.service_name || l.title}${l.plan_name ? ` ${l.plan_name}` : ''}`);
    setText('[data-join-seat-price]', naira(l.checkout.seatPrice));
    setText('[data-join-platform-fee]', naira(l.checkout.displayPlatformFee));
    setText('[data-join-billing]', `${PERIOD_LONG[l.billing_period] || 'Every 30 days'} · no auto-renewal`);
    setText('[data-join-until]', date(Date.now() + (Number(l.duration_days) || 30) * 86400000));
    setText('[data-join-total]', naira(l.checkout.total));
    // Invite-based plans: where the host sends the invite (defaults to the account email).
    const invite = q('[data-join-invite]');
    invite.hidden = l.sharing_method !== 'invitation';
    const inviteInput = q('[data-join-invite-email]');
    if (!inviteInput.value && state.me && state.me.email) inviteInput.value = state.me.email;
    setText('[data-join-terms-text]', `I understand that SplitRush is an independent platform and is not affiliated with ${service}, and I agree to comply with ${service}'s terms of use and the applicable sharing rules.`);
  }

  // ---- payment ---------------------------------------------------------------------------------
  const inviteEmail = () => {
    if (!state.listing || state.listing.sharing_method !== 'invitation') return undefined;
    const value = q('[data-join-invite-email]').value.trim();
    return value || undefined;
  };
  const walletUsable = () => state.wallet && state.wallet.walletCheckoutEnabled === true;
  const walletEnough = () => walletUsable() && Number(state.wallet.availableBalance) >= total();
  const methodReady = () => (state.method === 'bank') || (state.method === 'wallet' && walletEnough());

  function renderPayment() {
    const walletRadio = q('[data-join-method][value="wallet"]');
    const walletCard = q('[data-join-method-wallet]');
    const line = q('[data-join-wallet-line]');
    const hint = q('[data-join-method-hint]');
    const balance = state.wallet ? Number(state.wallet.availableBalance) : 0;
    line.classList.remove('is-error');
    if (!walletUsable()) {
      line.textContent = 'Not available right now';
      walletRadio.disabled = true;
      walletCard.classList.add('is-disabled');
      if (state.method === 'wallet') state.method = null;
    } else {
      walletRadio.disabled = false;
      walletCard.classList.remove('is-disabled');
      line.textContent = walletEnough() ? `${naira(balance)} available` : `${naira(balance)} (insufficient funds)`;
      line.classList.toggle('is-error', !walletEnough());
    }
    show('[data-join-fund]', walletUsable() && !walletEnough());
    dialog.querySelectorAll('[data-join-method]').forEach((radio) => {
      radio.checked = radio.value === state.method;
      radio.closest('.join-method').classList.toggle('is-selected', radio.checked);
    });

    let message = '';
    if (state.method === 'wallet' && walletEnough()) message = `${naira(total())} will be deducted, leaving ${naira(balance - total())}.`;
    else if (state.method === 'wallet') message = `You need ${naira(total() - balance)} more. Fund your wallet and continue right here.`;
    else if (state.method === 'bank') message = 'You will get a one-time account number to transfer the exact amount.';
    if (state.wallet && Number(state.wallet.settlingBalance) > 0) message += ` ${naira(state.wallet.settlingBalance)} is still settling.`;
    hint.textContent = message.trim();
    hint.hidden = !message.trim();
    renderFooter();
  }

  async function refreshWallet() {
    try {
      state.wallet = await requestJson('/api/wallet');
      document.dispatchEvent(new CustomEvent('splitrush:wallet-loaded', { detail: state.wallet }));
    } catch {
      state.wallet = null;
    }
    if (state.step === 'payment') renderPayment();
  }

  // ---- bank transfer ---------------------------------------------------------------------------
  function renderTransfer(payment) {
    state.payment = payment;
    setText('[data-join-provider-amount]', naira(payment.providerAmount));
    setText('[data-join-bank-name]', payment.bankName);
    setText('[data-join-account-number]', payment.accountNumber);
    show('[data-join-account-name-row]', Boolean(payment.accountName));
    setText('[data-join-account-name]', payment.accountName || '');
    const expiresAt = new Date(payment.expiresAt);
    const by = expiresAt.toLocaleTimeString('en-NG', { hour: 'numeric', minute: '2-digit', hour12: true });
    setText('[data-join-instructions]', `${payment.instructions ? `${payment.instructions}. ` : ''}Transfer exactly ${naira(payment.providerAmount)} in one transfer before ${by}. Already sent it? Tap “I've sent it” and we'll confirm your seat as soon as Flutterwave verifies the payment.`);
    show('[data-join-cancel-confirm]', false);
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setText('[data-join-countdown]', seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : 'Expired');
      setText('[data-join-timer-label]', seconds ? 'Account number expires in' : 'This account number has expired');
      q('.join-timer').classList.toggle('is-expired', !seconds);
      if (!seconds) {
        window.clearInterval(state.countdownTimer);
        setStatus('Do not send new money to this account. If you already paid, we will still confirm it once Flutterwave verifies the transfer.', 'error');
      }
    };
    tick();
    window.clearInterval(state.countdownTimer);
    state.countdownTimer = window.setInterval(tick, 1000);
    // Status checks start straight away; the "I've sent it" button only changes the message.
    window.clearInterval(state.pollTimer);
    state.pollTimer = window.setInterval(checkPayment, POLL_MS);
  }

  async function checkPayment() {
    if (!state.payment) return;
    try {
      const result = await requestJson(`/api/payments/${encodeURIComponent(state.payment.paymentId)}/status`);
      if (result.status === 'successful') {
        state.membershipId = result.membershipId || null;
        showSuccess(successText(state.listing && ['credentials', 'invite_link'].includes(state.listing.sharing_method) ? 'active' : 'pending_invitation'));
      } else if (result.status === 'refunded') {
        stopTimers();
        setStatus('Your payment arrived after the last seat was taken, so the full amount was added to your SplitRush wallet.', 'error');
      } else if (result.status === 'flagged') {
        stopTimers();
        setStatus('We received a payment that needs a manual check (for example, a different amount). Our team will contact you.', 'error');
      } else if (result.status === 'failed') {
        stopTimers();
        state.payment = null;
        goTo('payment', { push: false });
        renderPayment();
        setStatus('The transfer did not go through. You can try again.', 'error');
      }
    } catch (error) {
      setStatus(error.message, 'error');
    }
  }

  // What happens next, from the listing's access method (the server already sent the same in-app message).
  function successText(membershipStatus) {
    if (membershipStatus === 'active') {
      const what = state.listing && state.listing.sharing_method === 'invite_link' ? 'invite link is' : 'login details are';
      return `Payment verified. Your ${what} ready: open your subscription to see ${what === 'invite link is' ? 'it' : 'them'}.`;
    }
    const by = new Date(Date.now() + 12 * 3600000).toLocaleString('en-NG', { hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' });
    return `Payment verified. Your host must send your invite by ${by}. We will email you when it is sent.`;
  }

  function showSuccess(message) {
    stopTimers();
    state.payment = null;
    state.history = [];
    setText('[data-join-success-text]', message);
    goTo('success', { push: false });
    document.dispatchEvent(new CustomEvent('splitrush:joined', { detail: { subscriptionId: state.listing.id } }));
  }

  // ---- open / login ----------------------------------------------------------------------------
  function requireLogin(listingId) {
    store.set(listingId);
    const loginTrigger = document.querySelector('[data-auth="login"]');
    if (loginTrigger) {
      loginTrigger.click();                       // this page already has the login dialog
    } else {
      window.location.assign(`/?auth=login&join=${encodeURIComponent(listingId)}`);
    }
  }

  function reset() {
    stopTimers();
    Object.assign(state, { listing: null, wallet: null, member: false, own: false, step: null, history: [], method: null, payment: null, busy: false, membershipId: null });
    q('[data-join-invite-email]').value = '';
    terms.checked = false;
    if (fundingPanel) fundingPanel.hidden = true;
    dialog.querySelectorAll('[data-join-step]').forEach((section) => { section.hidden = true; });
    show('[data-join-loading]', true);
    footer.hidden = true;
    backButton.hidden = true;
    setText('[data-join-bar-title]', 'Subscription details');
    setStatus('');
  }

  async function openJoin(listingId) {
    if (!UUID.test(String(listingId))) return;
    let me;
    try {
      me = await requestJson('/api/auth/me');
    } catch (error) {
      if (error.status === 401) { requireLogin(listingId); return; }
    }
    store.clear();
    reset();
    state.me = me || null;
    if (!dialog.open) dialog.showModal();
    const [listingResult, walletResult, membershipsResult, bookmarksResult] = await Promise.allSettled([
      requestJson(`/api/subscriptions/${encodeURIComponent(listingId)}`),
      requestJson('/api/wallet'),
      requestJson('/api/memberships'),
      requestJson('/api/subscriptions/bookmarks'),
    ]);
    show('[data-join-loading]', false);
    if (listingResult.status === 'rejected') {
      setStatus(listingResult.reason.status === 404 ? 'This subscription is no longer available.' : listingResult.reason.message, 'error');
      return;
    }
    state.listing = listingResult.value;
    state.wallet = walletResult.status === 'fulfilled' ? walletResult.value : null;
    if (state.wallet) document.dispatchEvent(new CustomEvent('splitrush:wallet-loaded', { detail: state.wallet }));
    state.own = Boolean(state.me && state.listing.owner_id && state.listing.owner_id === state.me.id);
    state.member = membershipsResult.status === 'fulfilled' && Array.isArray(membershipsResult.value)
      && membershipsResult.value.some((m) => m.as_joiner && m.subscription_id === state.listing.id && LIVE_MEMBERSHIP.includes(m.status));
    const saved = bookmarksResult.status === 'fulfilled' && Array.isArray(bookmarksResult.value)
      && bookmarksResult.value.some((b) => b.id === state.listing.id);
    q('[data-join-bookmark]').setAttribute('aria-pressed', String(saved));
    renderDetails();
    goTo('details', { push: false });
  }

  // ---- events ----------------------------------------------------------------------------------
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-join-id]');
    if (!trigger || trigger.disabled || dialog.contains(trigger)) return;
    event.preventDefault();
    openJoin(trigger.dataset.joinId);
  });

  primary.addEventListener('click', async () => {
    if (state.busy || !state.listing) return;
    const { step, listing } = state;
    if (step === 'details') {
      renderSummary();
      goTo('summary');
      return;
    }
    if (step === 'summary') {
      if (!terms.checked) return;
      if (listing.approval_mode === 'manual') {
        state.busy = true;
        renderFooter();
        try {
          const result = await send(`/api/subscriptions/${encodeURIComponent(listing.id)}/join`, 'POST', { termsAccepted: true }, true);
          setStatus(result.message || 'Your request was sent to the host. You can pay once they approve it.', 'success');
          primary.textContent = 'Request sent';
          state.busy = false;
          primary.disabled = true;
          return;
        } catch (error) {
          setStatus(error.message, 'error');
        }
        state.busy = false;
        renderFooter();
        return;
      }
      goTo('payment');
      renderPayment();
      return;
    }
    if (step === 'payment') {
      if (!methodReady()) return;
      state.busy = true;
      renderFooter();
      setStatus(state.method === 'wallet' ? 'Processing your wallet payment…' : 'Creating your bank transfer account…', 'pending');
      try {
        if (state.method === 'wallet') {
          const paid = await send('/api/wallet/pay', 'POST', { subscriptionId: listing.id, termsAccepted: true, inviteEmail: inviteEmail() }, true);
          state.busy = false;
          state.membershipId = paid.membershipId || null;
          showSuccess(successText(paid.membershipStatus));
        } else {
          const payment = await send('/api/wallet/bank-transfer', 'POST', { subscriptionId: listing.id, termsAccepted: true, inviteEmail: inviteEmail() }, true);
          state.busy = false;
          goTo('transfer');
          renderTransfer(payment);
          if (payment.resumed) setStatus('You already started a transfer for this seat, so we are showing the same account.', 'pending');
        }
      } catch (error) {
        state.busy = false;
        setStatus(error.message, 'error');
        await refreshWallet();
        renderFooter();
      }
      return;
    }
    if (step === 'transfer') {
      // Only changes what the customer sees. Payment is confirmed by Flutterwave, never by this button.
      setStatus('Thanks. Waiting for Flutterwave to confirm your transfer — this usually takes a few minutes. You can keep this open.', 'pending');
      checkPayment();
      return;
    }
    if (step === 'success') window.location.assign(state.membershipId ? `/home/subs/${encodeURIComponent(state.membershipId)}` : '/home');
  });

  secondary.addEventListener('click', () => {
    if (state.step === 'transfer') show('[data-join-cancel-confirm]', true);
    if (state.step === 'success') dialog.close();
  });

  q('[data-join-continue]').addEventListener('click', () => show('[data-join-cancel-confirm]', false));
  q('[data-join-confirm-cancel]').addEventListener('click', async () => {
    if (!state.payment) return;
    try {
      await send(`/api/wallet/bank-transfer/${encodeURIComponent(state.payment.paymentId)}/cancel`, 'POST');
      stopTimers();
      state.payment = null;
      goTo('payment', { push: false });
      renderPayment();
      setStatus('Transfer cancelled and your seat released. If money still arrives, you get the seat if one is free, or it goes to your wallet.', 'error');
    } catch (error) {
      setStatus(error.message, 'error');
    }
  });

  backButton.addEventListener('click', () => {
    const previous = state.history.pop();
    if (!previous) return;
    goTo(previous, { push: false });
    if (previous === 'payment') renderPayment();
  });
  q('[data-join-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    stopTimers();
    // A transfer in progress keeps going on the server; reopening Join shows the same account.
  });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });

  terms.addEventListener('change', renderFooter);
  dialog.querySelectorAll('[data-join-method]').forEach((radio) => {
    radio.addEventListener('change', () => {
      state.method = radio.value;
      if (fundingPanel && radio.value !== 'wallet') fundingPanel.hidden = true;
      renderPayment();
    });
  });
  q('[data-join-fund]').addEventListener('click', (event) => {
    event.preventDefault();
    state.method = 'wallet';
    renderPayment();
    if (!fundingPanel) return;
    const shortfall = total() - Number(state.wallet ? state.wallet.availableBalance : 0);
    if (state.wallet && state.wallet.fundingProvider === 'paystack') {
      // Paystack: the customer's own account opens on top, showing how much is still needed.
      document.dispatchEvent(new CustomEvent('splitrush:fund-open', { detail: { host: dialog, amount: shortfall } }));
      return;
    }
    fundingPanel.hidden = false;
    document.dispatchEvent(new CustomEvent('splitrush:funding-suggest', {
      detail: { amount: shortfall },
    }));
    fundingPanel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  // Funding keeps the listing, price and terms; only the balance is refreshed.
  document.addEventListener('splitrush:wallet-funded', async () => {
    if (!dialog.open || !state.listing) return;
    await refreshWallet();
    if (walletEnough() && fundingPanel) {
      fundingPanel.hidden = true;
      setStatus('Wallet funded. You can pay now.', 'success');
    }
  });

  q('[data-join-desc-toggle]').addEventListener('click', (event) => {
    const text = q('[data-join-desc]');
    const clamped = text.classList.toggle('is-clamped');
    event.currentTarget.textContent = clamped ? 'See more' : 'See less';
  });

  const COPY_TARGETS = { amount: '[data-join-provider-amount]', bank: '[data-join-bank-name]', number: '[data-join-account-number]', name: '[data-join-account-name]' };
  dialog.querySelectorAll('[data-join-copy]').forEach((button) => {
    button.addEventListener('click', async () => {
      const key = button.dataset.joinCopy;
      let text = q(COPY_TARGETS[key]).textContent;
      if (key === 'amount') text = text.replace(/[₦,]/g, '');
      try {
        await navigator.clipboard.writeText(text);
        button.classList.add('is-copied');
        setStatus(`${{ amount: 'Amount', bank: 'Bank name', number: 'Account number', name: 'Account name' }[key]} copied.`, 'success');
        window.setTimeout(() => button.classList.remove('is-copied'), 1500);
      } catch {
        setStatus('Could not copy. Select the text and copy it manually.', 'error');
      }
    });
  });

  q('[data-join-share]').addEventListener('click', async () => {
    if (!state.listing) return;
    const url = new URL(`/subscriptions/${encodeURIComponent(state.listing.id)}`, window.location.origin).href;
    try {
      if (navigator.share) await navigator.share({ title: state.listing.title, url });
      else {
        await navigator.clipboard.writeText(url);
        setStatus('Link copied.', 'success');
      }
    } catch (error) {
      if (error.name !== 'AbortError') setStatus('Could not share this subscription.', 'error');
    }
  });
  q('[data-join-bookmark]').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (!state.listing) return;
    const saved = button.getAttribute('aria-pressed') === 'true';
    button.disabled = true;
    try {
      await send(`/api/subscriptions/${encodeURIComponent(state.listing.id)}/bookmark`, saved ? 'DELETE' : 'PUT');
      button.setAttribute('aria-pressed', String(!saved));
      setStatus(saved ? 'Removed from saved.' : 'Saved.', 'success');
    } catch (error) {
      setStatus(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });

  // ---- return from login -----------------------------------------------------------------------
  // /subscriptions/<id>?join=1 (after login) or ?join=<id>. The id must be a UUID and the listing is
  // re-fetched from the server, so a manipulated value can only ever show "no longer available".
  const params = new URLSearchParams(window.location.search);
  const joinParam = params.get('join');
  if (joinParam && !params.get('auth')) {
    const pathId = (window.location.pathname.match(/^\/subscriptions\/([0-9a-f-]{36})$/i) || [])[1];
    const target = joinParam === '1' ? pathId : joinParam;
    params.delete('join');
    const rest = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
    if (target && UUID.test(target)) openJoin(target);
  }

  window.SplitRushJoin = { open: openJoin };
})();

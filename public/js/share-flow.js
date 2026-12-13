// Share flow (/home/share): choose a service → choose a plan → set your profit → rules and access →
// review → POST /api/subscriptions. The catalogue and the profit limits come from the server
// (data-share on <main>). Every amount (seat price, fees, totals) comes from the server quote
// GET /api/plans/:id/pricing; this page never calculates money, and the POST carries only the plan,
// the profit %, the access method and the rules. For Password and Invite link offers it also carries
// the access details, typed in step 4: they live only in this page's memory (never in the saved draft,
// storage or logs), are sent once on publish, and are encrypted by the server.
(() => {
  const root = document.querySelector('[data-share-flow]');
  if (!root || !window.SplitRushDashboard) return;
  const { requestJson, csrfToken, makeText, makeOfferCard } = window.SplitRushDashboard;

  let data;
  try { data = JSON.parse(root.dataset.share); } catch { data = {}; }
  const services = data.services || [];
  const plans = data.plans || [];
  const config = data.config || {};
  const FEE_PERCENT = (Number(config.feeBps) || 0) / 100;
  const PROFIT = { minPercent: 15, maxPercent: 25, defaultPercent: 25, ...(config.profit || {}) };
  // New sharers may run a limited number of offers at a time (the server enforces it on publish).
  const LISTING_ALLOWANCE = config.listingAllowance === null || config.listingAllowance === undefined ? Infinity : Number(config.listingAllowance);
  const LISTING_CAP = Number(config.listingCap) || 1;
  const LIMIT_TEXT = LISTING_CAP === 1
    ? 'While you’re new, you can run one offer at a time. Close your current offer, or wait until it’s finished, to share another.'
    : `While you’re new, you can run up to ${LISTING_CAP} offers at a time. Close one, or wait until one is finished, to share another.`;

  const TITLES = ['Choose a service', 'Choose your plan', 'Set your profit', 'Rules and access', 'Review your offer'];
  const CYCLES = { monthly: 'Monthly', '30_days': 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly', one_time: 'One time' };
  const CYCLE_UNIT = { monthly: 'month', '30_days': 'month', quarterly: 'quarter', yearly: 'year', one_time: 'one time' };
  const PERIOD_SUFFIX = { monthly: '/mo', '30_days': '/mo', quarterly: '/3 mo', yearly: '/yr', one_time: '' };
  const METHODS = ['invitation', 'credentials', 'invite_link'];
  const METHOD_LABEL = { invitation: 'Invited', credentials: 'Password', invite_link: 'Invite link' };
  const METHOD_DESC = {
    invitation: 'Invite each member by email after they join and pay.',
    credentials: 'Members sign in with the account details you provide.',
    invite_link: 'Members open a join link you provide.',
  };
  const DRAFT_KEY = 'splitrush:share-draft';
  const BLANK = { serviceId: '', planId: '', profit: String(PROFIT.defaultPercent), approval: 'manual', access: '', notes: '', agree: false, whatsapp: false };

  const $ = (selector, scope = root) => scope.querySelector(selector);
  const $$ = (selector, scope = root) => [...scope.querySelectorAll(selector)];
  // Shows kobo only when there are any (₦57.50, ₦575).
  const koboText = (kobo) => {
    const value = Number(kobo) || 0;
    return `₦${(value / 100).toLocaleString('en-NG', { minimumFractionDigits: value % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
  };
  const percentText = (n) => `${Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 })}%`;

  // ---- Draft (non-secret choices only) --------------------------------------------------------
  const readDraft = () => {
    try { return JSON.parse(window.sessionStorage.getItem(DRAFT_KEY)) || {}; } catch { return {}; }
  };
  const saveDraft = () => {
    try { window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(state)); } catch { /* storage unavailable */ }
  };
  const clearDraft = () => {
    try { window.sessionStorage.removeItem(DRAFT_KEY); } catch { /* storage unavailable */ }
  };

  const BLANK_SECRETS = { username: '', password: '', instructions: '', inviteLink: '', linkInstructions: '' };
  let secrets = { ...BLANK_SECRETS };
  function wipeSecrets() {
    secrets = { ...BLANK_SECRETS };
    $$('[data-secret]').forEach((input) => { input.value = ''; input.removeAttribute('aria-invalid'); });
    const pw = $('#share-access-password');
    if (pw) pw.type = 'password';
    const toggle = $('[data-secret-toggle]');
    if (toggle) { toggle.setAttribute('aria-label', 'Show password'); toggle.setAttribute('aria-pressed', 'false'); }
  }
  const validLink = (value) => {
    try { const u = new URL(String(value).trim()); return u.protocol === 'https:' && Boolean(u.hostname); } catch { return false; }
  };

  const service = () => services.find((s) => s.id === state.serviceId);
  const plansFor = (serviceId) => plans.filter((p) => p.service_id === serviceId);
  const plan = () => plans.find((p) => p.id === state.planId);
  const cycleKey = () => (plan() ? plan().billing_period : '30_days');
  const methodsFor = (p) => METHODS.filter((m) => {
    const s = service();
    return s && s[m] && p && (!p.sharing_methods || p.sharing_methods.includes(m));
  });
  const accessAllowed = (method) => Boolean(method) && methodsFor(plan()).includes(method);
  // Why a plan can't be chosen (null when it can). The server checks all of this again.
  function planBlocked(p) {
    if (!p.original_price) return 'SplitRush hasn’t set this plan’s price yet.';
    if (!methodsFor(p).length) return 'No access method is approved for this plan yet.';
    if (LISTING_ALLOWANCE <= 0) return LIMIT_TEXT;
    return null;
  }

  let state = { ...BLANK, ...readDraft() };
  if (!services.some((s) => s.id === state.serviceId)) state = { ...BLANK };
  if (state.planId && (!plan() || plan().service_id !== state.serviceId || planBlocked(plan()))) state.planId = '';
  if (!Number.isFinite(Number(state.profit))) state.profit = BLANK.profit;
  state.profit = String(Math.min(PROFIT.maxPercent, Math.max(PROFIT.minPercent, Number(state.profit))));
  state.agree = false;   // the ownership confirmation is never carried over from a saved draft
  let step = 1;

  // ---- Server quote ---------------------------------------------------------------------------
  let quote = null;          // { planId, profit, plan, limits, pricing }
  let quoteError = '';
  let quoteSeq = 0;
  let quoteTimer = 0;
  const quoteFresh = () => quote && quote.planId === state.planId && quote.profit === state.profit;

  async function loadQuote() {
    if (!state.planId) return;
    if (quoteFresh()) { renderPriceStep(); return; }
    const seq = ++quoteSeq;
    const planId = state.planId;
    const profit = state.profit;
    $('[data-price-rows]').classList.add('is-loading');
    try {
      const body = await requestJson(`/api/plans/${encodeURIComponent(planId)}/pricing?profitPercent=${encodeURIComponent(profit)}`);
      if (seq !== quoteSeq) return;
      quote = { planId, profit, ...body };
      quoteError = '';
    } catch (error) {
      if (seq !== quoteSeq) return;
      quote = null;
      quoteError = error.message || 'The price could not be worked out. Please try again.';
    }
    $('[data-price-rows]').classList.remove('is-loading');
    if (step === 3) renderPriceStep();
    if (step === 5) renderReview();
  }
  const queueQuote = () => {
    window.clearTimeout(quoteTimer);
    quoteTimer = window.setTimeout(loadQuote, 200);
  };

  // ---- Rendering --------------------------------------------------------------------------------
  const progress = $('[data-progress]');
  const nextButton = $('[data-share-next]');

  function makeTile(s) {
    const tile = makeText('span', 'tile', String(s.name || '?').charAt(0).toUpperCase());
    tile.setAttribute('aria-hidden', 'true');
    if (!s.logo_path) return tile;
    const logo = document.createElement('span');
    logo.className = 'tile tile--logo';
    logo.setAttribute('aria-hidden', 'true');
    const image = document.createElement('img');
    image.src = s.logo_path;
    image.alt = '';
    image.loading = 'lazy';
    image.addEventListener('error', () => logo.replaceWith(tile), { once: true });
    logo.append(image);
    return logo;
  }

  function optionLabel({ name, value, checked, disabled, title, desc, tile, extra }) {
    const label = document.createElement('label');
    label.className = `join-method${checked ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = value;
    input.checked = checked;
    input.disabled = disabled;
    const text = document.createElement('span');
    text.className = 'join-method__text';
    text.append(makeText('strong', '', title), makeText('span', '', desc));
    if (extra) text.append(...extra);
    const radio = makeText('span', 'join-method__radio', '');
    radio.setAttribute('aria-hidden', 'true');
    if (tile) label.append(tile);
    label.append(input, text, radio);
    return label;
  }

  function renderServices() {
    const limit = $('[data-listing-limit]');
    limit.hidden = LISTING_ALLOWANCE > 0;
    $('p:last-child', limit).textContent = LIMIT_TEXT;
    const list = $('[data-service-list]');
    const query = $('[data-service-search]').value.trim().toLowerCase();
    const shown = services.filter((s) => s.name.toLowerCase().includes(query));
    list.replaceChildren();
    if (!services.length) {
      list.append(makeText('p', 'dashboard-empty', 'No services can be shared right now. Please check back soon.'));
      return;
    }
    if (!shown.length) {
      list.append(makeText('p', 'dashboard-empty', `No supported service matches “${query}”.`));
      return;
    }
    shown.forEach((s) => {
      const names = plansFor(s.id).map((p) => p.name);
      list.append(optionLabel({
        name: 'service', value: s.id, checked: s.id === state.serviceId, disabled: false,
        title: s.name, desc: names.length ? `Plans: ${names.join(', ')}` : 'No plans yet', tile: makeTile(s),
      }));
    });
  }

  function renderPlanStep() {
    const list = $('[data-plan-list]');
    const options = plansFor(state.serviceId);
    list.replaceChildren();
    if (!options.length) {
      list.append(makeText('p', 'dashboard-empty', 'This service has no plans that can be shared yet.'));
    }
    options.forEach((p) => {
      const blocked = planBlocked(p);
      const facts = [
        p.region,
        p.original_price ? `${koboText(p.original_price)} / ${CYCLE_UNIT[p.billing_period] || 'month'}` : null,
        CYCLES[p.billing_period] || 'Monthly',
        `${p.max_member_seats} member ${p.max_member_seats === 1 ? 'seat' : 'seats'}`,
      ].filter(Boolean).join(' · ');
      const methods = document.createElement('span');
      methods.className = 'share-plan__methods';
      methodsFor(p).forEach((m) => methods.append(makeText('span', '', METHOD_LABEL[m])));
      const extra = [methods];
      if (blocked) extra.push(makeText('span', 'share-plan__meta', blocked));
      list.append(optionLabel({
        name: 'plan', value: p.id, checked: p.id === state.planId, disabled: Boolean(blocked),
        title: p.name, desc: facts, tile: makeTile(service()), extra,
      }));
    });
    const restrictions = $('[data-plan-restrictions]');
    restrictions.hidden = !(plan() && plan().restrictions);
    restrictions.textContent = plan() && plan().restrictions ? `Plan rules: ${plan().restrictions}` : '';
  }

  function summaryRows(p, unit) {
    const rows = [
      [`Plan price`, `${koboText(p.originalPrice)} / ${unit}`],
      ['Member seats sold', String(p.sellableSeats)],
      [`Your profit (${percentText(p.profitPercent)})`, koboText(p.grossProfit)],
      [`SplitRush fee (${percentText(p.platformFeePercent)} of profit)`, `−${koboText(p.platformFee)} (${koboText(p.profitFeePerSeat)} per seat)`],
      ['Your net profit', koboText(p.netProfit)],
      ['Seat price', koboText(p.seatPrice)],
      ['Total selling price', koboText(p.sellingPrice)],
      [`Each member pays (incl. ${percentText(FEE_PERCENT)} service fee)`, koboText(p.joinerPaysPerSeat)],
      ['Your total income if all seats fill', koboText(p.totalIncome)],
    ];
    return rows.map(([term, value], index) => {
      const row = document.createElement('div');
      if (index === rows.length - 1) row.className = 'join-summary__total';
      row.append(makeText('dt', '', term), makeText('dd', '', value));
      return row;
    });
  }

  function renderPriceStep() {
    const range = $('#share-profit');
    range.min = String(PROFIT.minPercent);
    range.max = String(PROFIT.maxPercent);
    range.value = state.profit;
    range.disabled = PROFIT.minPercent === PROFIT.maxPercent;
    $('[data-profit-value]').textContent = percentText(state.profit);
    $('[data-profit-min]').textContent = percentText(PROFIT.minPercent);
    $('[data-profit-max]').textContent = percentText(PROFIT.maxPercent);
    const rows = $('[data-price-rows]');
    if (quoteFresh()) {
      const p = quote.pricing;
      $('[data-seat-price]').textContent = koboText(p.seatPrice);
      $('[data-joiner-pays]').textContent = `Members pay ${koboText(p.joinerPaysPerSeat)} with the service fee · you keep ${koboText(p.sharerEarningPerSeat)} per seat`;
      rows.replaceChildren(...summaryRows(p, CYCLE_UNIT[cycleKey()] || 'month'));
      $('[data-err="profit"]').textContent = '';
    } else {
      $('[data-seat-price]').textContent = '…';
      $('[data-joiner-pays]').textContent = '';
      if (quoteError) {
        rows.replaceChildren();
        $('[data-err="profit"]').textContent = quoteError;
      }
    }
  }

  function renderAccessStep() {
    if (!accessAllowed(state.access)) state.access = METHODS.find(accessAllowed) || '';
    $$('[data-access-option]').forEach((label) => {
      const method = label.dataset.accessOption;
      const allowed = accessAllowed(method);
      const input = $('input', label);
      input.disabled = !allowed;
      label.hidden = !allowed && method === 'invite_link';   // only offered where SplitRush approved it
      label.classList.toggle('is-disabled', !allowed);
      $('[data-access-desc]', label).textContent = allowed ? METHOD_DESC[method] : 'Not allowed for this service or plan.';
    });
    $$('[data-access-note]').forEach((note) => { note.hidden = note.dataset.accessNote !== state.access; });
    $$('[data-access-fields]').forEach((fields) => { fields.hidden = fields.dataset.accessFields !== state.access; });
    $$('[data-access-service]').forEach((name) => { name.textContent = service() ? service().name : 'the service'; });
  }

  function reviewRow(title, text, editStep) {
    const row = document.createElement('div');
    row.className = 'share-review__row';
    const info = document.createElement('div');
    info.append(makeText('h3', '', title), makeText('p', '', text));
    const edit = makeText('button', 'share-review__edit', 'Edit');
    edit.type = 'button';
    edit.dataset.edit = String(editStep);
    edit.setAttribute('aria-label', `Edit ${title.toLowerCase()}`);
    row.append(info, edit);
    return row;
  }

  function renderReview() {
    const s = service();
    const pl = plan();
    if (!quoteFresh()) {
      $('[data-preview]').replaceChildren();
      $('[data-review]').replaceChildren(makeText('p', 'share-small', quoteError || 'Working out your price…'));
      $('[data-review-rows]').replaceChildren();
      if (!quoteError) loadQuote();
      return;
    }
    const p = quote.pricing;
    const discountPct = p.originalPrice > p.seatPrice ? Math.round((1 - p.seatPrice / p.originalPrice) * 100) : 0;
    const card = makeOfferCard({
      id: '', service_name: s.name, plan_name: pl.name, title: `${s.name} ${pl.name}`, logo_path: s.logo_path,
      plan_price: p.seatPrice, original: discountPct > 0 ? p.originalPrice : 0, discountPct, periodSuffix: PERIOD_SUFFIX[cycleKey()] ?? '/mo',
      seatsTotal: p.sellableSeats, seatsLeft: p.sellableSeats, seatsTaken: 0, filledPct: 0, hostBadge: null,
    }, 0);
    const join = card.querySelector('[data-join-id]');
    if (join) { join.removeAttribute('data-join-id'); join.disabled = true; join.textContent = 'Join now'; }
    card.setAttribute('aria-label', 'Preview of your offer');
    $('[data-preview]').replaceChildren(card);
    const unit = CYCLE_UNIT[cycleKey()] || 'month';
    $('[data-review]').replaceChildren(
      reviewRow('Plan', [s.name, pl.name, pl.region, `${koboText(p.originalPrice)} / ${unit}`, `${p.sellableSeats} member ${p.sellableSeats === 1 ? 'seat' : 'seats'}`].filter(Boolean).join(' · '), 2),
      reviewRow('Profit', `${percentText(p.profitPercent)} · ${koboText(p.seatPrice)} per seat · net profit ${koboText(p.netProfit)} if all seats fill`, 3),
      reviewRow('Rules and access', [
        state.approval === 'manual' ? 'You approve each request' : 'Accepted automatically',
        config.whatsappReady && state.whatsapp ? 'Members can WhatsApp you' : '',
        METHOD_LABEL[state.access] + ({ credentials: ' (login details added, stored encrypted)', invite_link: ' (invite link added, stored encrypted)' }[state.access] || ''),
        state.notes.trim(),
      ].filter(Boolean).join(' · '), 4),
    );
    $('[data-review-rows]').replaceChildren(...summaryRows(p, unit));
  }

  function fillInputs() {
    $$('[data-key]').forEach((input) => {
      const value = state[input.dataset.key];
      if (input.dataset.on) input.checked = value === input.dataset.on;   // two-value switch (approval)
      else if (input.type === 'checkbox') input.checked = Boolean(value);
      else if (input.type === 'radio') input.checked = input.value === value;
      else input.value = value ?? '';
    });
    $$('.join-method').forEach((label) => {
      const input = $('input', label);
      label.classList.toggle('is-selected', Boolean(input && input.checked));
    });
  }

  function goStep(n, { focus = true } = {}) {
    step = n;
    $$('[data-step]').forEach((panel) => { panel.hidden = Number(panel.dataset.step) !== n; });
    if (n === 4) renderAccessStep();
    fillInputs();
    if (n === 1) renderServices();
    if (n === 2) renderPlanStep();
    if (n === 3) { renderPriceStep(); loadQuote(); }
    if (n === 5) renderReview();
    $('[data-step-title]').textContent = TITLES[n - 1];
    $('[data-step-count]').textContent = `Step ${n} of 5`;
    progress.setAttribute('aria-valuenow', String(n));
    $('span', progress).style.width = `${(n / 5) * 100}%`;
    nextButton.textContent = n === 5 ? 'Publish offer' : 'Continue';
    showErrors({});
    saveDraft();
    if (focus) {
      window.scrollTo(0, 0);
      $('[data-step-title]').focus({ preventScroll: true });
    }
  }

  // ---- Validation -------------------------------------------------------------------------------
  function validate(n) {
    const errors = {};
    if (n === 1 && LISTING_ALLOWANCE <= 0) errors.service = LIMIT_TEXT;
    else if (n === 1 && !service()) errors.service = 'Choose a service to continue.';
    if (n === 2) {
      if (!plan() || plan().service_id !== state.serviceId) errors.planId = 'Choose your plan to continue.';
      else if (planBlocked(plan())) errors.planId = planBlocked(plan());
    }
    if (n === 3) {
      const value = Number(state.profit);
      if (!(value >= PROFIT.minPercent && value <= PROFIT.maxPercent)) {
        errors.profit = `Choose a profit between ${percentText(PROFIT.minPercent)} and ${percentText(PROFIT.maxPercent)}.`;
      } else if (!quoteFresh()) errors.profit = quoteError || 'Still working out your price. Please wait a moment.';
    }
    if (n === 4) {
      if (!accessAllowed(state.access)) errors.access = 'Choose how members will get access.';
      if (state.access === 'credentials') {
        if (!secrets.username.trim()) errors.username = 'Enter the account email or username members will use.';
        if (!secrets.password) errors.password = 'Enter the account password members will use.';
      }
      if (state.access === 'invite_link') {
        if (!secrets.inviteLink.trim()) errors.inviteLink = 'Enter the invite link members should open.';
        else if (!validLink(secrets.inviteLink)) errors.inviteLink = 'Enter a full link that starts with https://';
      }
      if (!state.agree) errors.agree = 'Please confirm that you own this account and can share it.';
    }
    return errors;
  }

  function showErrors(errors) {
    $$('[data-err]').forEach((el) => {
      if (el.dataset.err === 'profit' && !errors.profit && quoteError && step === 3) return;
      el.textContent = errors[el.dataset.err] || '';
    });
    $$('[data-key]').forEach((input) => {
      if (errors[input.dataset.key]) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    });
    $$('[data-secret]').forEach((input) => {
      if (errors[input.dataset.secret]) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    });
    const panel = $(`[data-step="${step}"]`);
    const first = panel && ($('[aria-invalid="true"]', panel)
      || (errors.service && $('input[name="service"]', panel))
      || (errors.planId && $('input[name="plan"]:not(:disabled)', panel)));
    if (first) first.focus();
  }

  // ---- Events -----------------------------------------------------------------------------------
  const form = $('[data-share-form]');
  const isChoice = (input) => input.matches('select, input[type="radio"], input[type="checkbox"]');
  // Text fields and the slider update on "input"; selects, radios and checkboxes on "change".
  form.addEventListener('input', (event) => { if (!isChoice(event.target)) onFieldChange(event.target); });
  form.addEventListener('change', (event) => { if (isChoice(event.target)) onFieldChange(event.target); });

  function onFieldChange(input) {
    if (input.matches('[data-service-search]')) { renderServices(); return; }
    if (input.dataset.secret) {
      secrets[input.dataset.secret] = input.value;
      input.removeAttribute('aria-invalid');
      const error = $(`[data-err="${input.dataset.secret}"]`);
      if (error) error.textContent = '';
      return;
    }
    if (input.name === 'service') {
      if (state.serviceId !== input.value) { state = { ...BLANK, serviceId: input.value, profit: state.profit }; wipeSecrets(); }
      $$('.join-method', $('[data-service-list]')).forEach((label) => label.classList.toggle('is-selected', $('input', label).checked));
      $('[data-err="service"]').textContent = '';
      saveDraft();
      return;
    }
    if (input.name === 'plan') {
      state.planId = input.value;
      if (!accessAllowed(state.access)) state.access = '';
      quote = null;
      quoteError = '';
      $$('.join-method', $('[data-plan-list]')).forEach((label) => label.classList.toggle('is-selected', $('input', label).checked));
      renderPlanStep();
      $('[data-err="planId"]').textContent = '';
      saveDraft();
      return;
    }
    const key = input.dataset.key;
    if (!key) return;
    if (input.dataset.on) state[key] = input.checked ? input.dataset.on : input.dataset.off;
    else state[key] = input.type === 'checkbox' ? input.checked : input.value;
    if (key === 'profit') {
      $('[data-profit-value]').textContent = percentText(state.profit);
      quoteError = '';
      queueQuote();
    }
    if (input.type === 'radio') {
      $$(`input[name="${input.name}"]`, form).forEach((radio) => radio.closest('.join-method').classList.toggle('is-selected', radio.checked));
      if (key === 'access') renderAccessStep();
    }
    input.removeAttribute('aria-invalid');
    const error = $(`[data-err="${key}"]`);
    if (error) error.textContent = '';
    saveDraft();
  }

  form.addEventListener('click', (event) => {
    const edit = event.target.closest('[data-edit]');
    if (edit) goStep(Number(edit.dataset.edit));
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const errors = validate(step);
    if (Object.keys(errors).length) { showErrors(errors); return; }
    if (step < 5) goStep(step + 1);
    else publish();
  });

  $('[data-share-back]').addEventListener('click', () => {
    if (step > 1) goStep(step - 1);
    else window.location.assign('/home');
  });

  // ---- Publish ----------------------------------------------------------------------------------
  async function publish() {
    // Re-run every step's checks: a stale draft can skip ahead.
    for (let n = 1; n <= 4; n += 1) {
      const errors = validate(n);
      if (Object.keys(errors).length) { goStep(n); showErrors(errors); return; }
    }
    // No amounts or seat counts: the server prices the listing from the plan and the profit %.
    const body = {
      planId: state.planId,
      profitPercent: Number(state.profit),
      approvalMode: state.approval === 'automatic' ? 'automatic' : 'manual',
      sharingMethod: state.access,
      providerAttestation: true,
    };
    if (config.whatsappReady && state.whatsapp === true) body.memberWhatsapp = true;
    if (state.notes.trim()) body.description = state.notes.trim();
    if (state.access === 'credentials') {
      body.accessDetails = { username: secrets.username.trim(), password: secrets.password };
      if (secrets.instructions.trim()) body.accessDetails.instructions = secrets.instructions.trim();
    } else if (state.access === 'invite_link') {
      body.accessDetails = { inviteLink: secrets.inviteLink.trim() };
      if (secrets.linkInstructions.trim()) body.accessDetails.instructions = secrets.linkInstructions.trim();
    }

    nextButton.disabled = true;
    nextButton.textContent = 'Publishing…';
    $('[data-err="submit"]').textContent = '';
    try {
      await requestJson('/api/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
        body: JSON.stringify(body),
      });
      clearDraft();
      state = { ...BLANK };
      wipeSecrets();
      quote = null;
      $('[data-share-view="wizard"]').hidden = true;
      $('[data-share-view="success"]').hidden = false;
      window.scrollTo(0, 0);
      $('#share-success-title').focus({ preventScroll: true });
    } catch (error) {
      $('[data-err="submit"]').textContent = `Your offer wasn’t published. ${error.message}`;
    } finally {
      nextButton.disabled = false;
      nextButton.textContent = 'Publish offer';
    }
  }

  // Show / hide the password being typed.
  const secretToggle = $('[data-secret-toggle]');
  if (secretToggle) {
    secretToggle.addEventListener('click', () => {
      const pw = $('#share-access-password');
      const showing = pw.type === 'text';
      pw.type = showing ? 'password' : 'text';
      secretToggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      secretToggle.setAttribute('aria-pressed', String(!showing));
    });
  }

  $('[data-share-again]').addEventListener('click', () => {
    state = { ...BLANK };
    wipeSecrets();
    quote = null;
    $('[data-service-search]').value = '';
    $('[data-share-view="success"]').hidden = true;
    $('[data-share-view="wizard"]').hidden = false;
    goStep(1);
  });

  // A saved draft keeps its choices; the flow always starts at step 1 and the owner re-confirms.
  goStep(1, { focus: false });
})();

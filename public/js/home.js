/* =========================================================
   SplitRush landing page behaviour (adapted from design/script.js)
   1. Rotating service name (live service names from the server)
   2. Offers: category pills, nav search, sort, show more — on server-rendered cards
   3. How-it-works switch (join / host)
   4. Host payback calculator
   5. Nav shadow
   Joining is handled by join-checkout.js ([data-join-id]); log in / sign up by auth.js ([data-auth]).
   ========================================================= */
(() => {
  const grid = document.getElementById('grid');
  if (!grid) return;

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const naira = (n) => `₦${Math.round(n).toLocaleString('en-NG')}`;
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const scrollBehavior = reduceMotion ? 'auto' : 'smooth';

  /* 1. ROTATING SERVICE NAME (design/script.js) ------------------------------------------- */
  const rotator = $('#rotator');
  const words = ['Netflix', 'Spotify', 'ChatGPT', 'Canva', 'YouTube'];
  if (rotator && !reduceMotion) {
    let wordIndex = 0;
    setInterval(() => {
      rotator.classList.add('is-out');
      setTimeout(() => {
        wordIndex = (wordIndex + 1) % words.length;
        rotator.textContent = words[wordIndex];
        rotator.classList.remove('is-out');
      }, 200);
    }, 2600);
  }

  /* 2. OFFERS ------------------------------------------------------------------------------ */
  const PAGE_SIZE = 9;
  const cards = $$('[data-offer]', grid).map((el) => ({
    el,
    cat: el.dataset.cat,
    text: el.dataset.search,
    price: Number(el.dataset.price),
    left: Number(el.dataset.left),
    discount: Number(el.dataset.discount),
    order: Number(el.dataset.order),
  }));
  const empty = $('#empty');
  const moreWrap = $('#more-wrap');
  const count = $('#offers-count');
  const searchInput = $('#search');
  const selectedChip = $('.chips--cats .chip[aria-selected="true"]');
  const state = {
    category: selectedChip ? selectedChip.dataset.cat : 'all',
    query: searchInput ? searchInput.value.trim().toLowerCase() : '',
    sort: 'filling',
    limit: PAGE_SIZE,
  };

  const sorters = {
    filling: (a, b) => a.left - b.left || a.price - b.price || a.order - b.order,
    price: (a, b) => a.price - b.price || a.order - b.order,
    saving: (a, b) => b.discount - a.discount || a.order - b.order,
  };

  function render() {
    const list = cards
      .filter((c) => (state.category === 'all' || c.cat === state.category) && (!state.query || c.text.includes(state.query)))
      .sort(sorters[state.sort]);
    const visible = new Set(list.slice(0, state.limit).map((c) => c.el));
    list.forEach((c, i) => { c.el.style.setProperty('--i', String(i % PAGE_SIZE)); grid.append(c.el); });
    cards.forEach((c) => { c.el.hidden = !visible.has(c.el); });
    const open = list.reduce((n, c) => n + c.left, 0);
    empty.hidden = list.length > 0;
    moreWrap.hidden = list.length <= state.limit;
    count.innerHTML = '';
    const strong = document.createElement('b');
    strong.textContent = `${list.length} ${list.length === 1 ? 'plan' : 'plans'}`;
    count.append(strong, ` · ${open} open ${open === 1 ? 'seat' : 'seats'}`);
  }

  function setCategory(cat, { scroll = true } = {}) {
    state.category = cat;
    state.limit = PAGE_SIZE;
    $$('.chips--cats .chip').forEach((b) => {
      const on = b.dataset.cat === cat;
      b.setAttribute('aria-selected', String(on));
      if (on && scroll) b.scrollIntoView({ behavior: scrollBehavior, block: 'nearest', inline: 'center' });
    });
    const url = new URL(window.location.href);
    if (cat === 'all') url.searchParams.delete('category');
    else url.searchParams.set('category', cat);
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    render();
  }

  // Sideways scrolling of the category row lives in category-row.js (shared with My subs).

  $$('.chips--cats .chip').forEach((b) => b.addEventListener('click', () => setCategory(b.dataset.cat)));
  // Footer category links: filter in place instead of reloading
  $$('[data-jump-cat]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    setCategory(a.dataset.jumpCat, { scroll: false });
    $('#offers').scrollIntoView({ behavior: scrollBehavior });
  }));
  $('#sort').addEventListener('change', (e) => { state.sort = e.target.value; render(); });
  $('#more').addEventListener('click', () => { state.limit += PAGE_SIZE; render(); });

  // Search: icon in the nav opens a drop-down search box that filters the cards
  const searchPanel = $('#search-panel');
  const searchToggle = $('#search-toggle');
  const offers = $('#offers');
  const showResults = () => offers.scrollIntoView({ behavior: scrollBehavior });
  function openSearch() {
    searchPanel.hidden = false;
    searchToggle.setAttribute('aria-expanded', 'true');
    searchToggle.setAttribute('aria-label', 'Close search');
    searchInput.focus();
  }
  function closeSearch() {
    searchPanel.hidden = true;
    searchToggle.setAttribute('aria-expanded', 'false');
    searchToggle.setAttribute('aria-label', 'Search plans');
    if (searchInput.value) {           // closing clears the filter so no hidden search stays active
      searchInput.value = '';
      state.query = '';
      state.limit = PAGE_SIZE;
      const url = new URL(window.location.href);
      if (url.searchParams.has('search')) {
        // The server narrowed the list for ?search=; reload the full list.
        url.searchParams.delete('search');
        window.location.assign(url.pathname + url.search + url.hash);
        return;
      }
      render();
    }
    searchToggle.focus();
  }
  searchToggle.addEventListener('click', () => (searchPanel.hidden ? openSearch() : closeSearch()));

  let scrolledForQuery = false;
  searchInput.addEventListener('input', debounce((e) => {
    state.query = e.target.value.trim().toLowerCase();
    state.limit = PAGE_SIZE;
    render();
    if (state.query && !scrolledForQuery && offers.getBoundingClientRect().top > window.innerHeight * 0.5) {
      showResults(); scrolledForQuery = true;
    }
    if (!state.query) scrolledForQuery = false;
  }, 150));
  $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); showResults(); });

  // "/" opens search, Escape closes it
  document.addEventListener('keydown', (e) => {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)
      || document.querySelector('dialog[open]');
    if (e.key === '/' && !typing) { e.preventDefault(); openSearch(); }
    if (e.key === 'Escape' && !searchPanel.hidden && !document.querySelector('dialog[open]')) closeSearch();
  });

  if (state.query) {                    // arrived with ?search=
    searchPanel.hidden = false;
    searchToggle.setAttribute('aria-expanded', 'true');
    searchToggle.setAttribute('aria-label', 'Close search');
  }
  render();
  if (selectedChip && state.category !== 'all') {
    selectedChip.scrollIntoView({ block: 'nearest', inline: 'center' });
  }

  /* 3. HOW IT WORKS — join / host switch ------------------------------------------------ */
  function setPanel(name) {
    $$('.switch button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.panel === name)));
    $('#panel-join').hidden = name !== 'join';
    $('#panel-host').hidden = name !== 'host';
  }
  $$('.switch button').forEach((b) => b.addEventListener('click', () => setPanel(b.dataset.panel)));
  $$('[data-goto-path]').forEach((a) => a.addEventListener('click', () => setPanel(a.dataset.gotoPath)));

  /* 4. HOST PAYBACK CALCULATOR -------------------------------------------------------------
     Even split across shared seats + the host's own seat. The host receives the seat price;
     SplitRush's 10% fee is added on top of what members pay (pricingService.joinCheckoutBreakdown). */
  const calcPrice = $('#calc-price');
  const calcSeats = $('#calc-seats');
  function updateCalc() {
    const price = Math.max(0, Number(calcPrice.value) || 0);
    const seats = Number(calcSeats.value);
    const each = price / (seats + 1);
    const earn = each * seats;
    $('#calc-seats-out').textContent = seats;
    $('#calc-each').textContent = naira(each);
    $('#calc-earn').textContent = `${naira(earn)}/mo`;
    const dots = $('#calc-dots');
    dots.replaceChildren();
    const mine = document.createElement('span');
    mine.className = 'seat is-taken';
    mine.title = 'You';
    dots.append(mine);
    for (let i = 0; i < seats; i += 1) {
      const dot = document.createElement('span');
      dot.className = 'seat';
      dots.append(dot);
    }
  }
  calcPrice.addEventListener('input', updateCalc);
  calcSeats.addEventListener('input', updateCalc);
  updateCalc();

  /* 5. NAV SHADOW ------------------------------------------------------------------------------ */
  const nav = $('#nav');
  window.addEventListener('scroll', () => nav.classList.toggle('is-scrolled', window.scrollY > 8), { passive: true });
})();

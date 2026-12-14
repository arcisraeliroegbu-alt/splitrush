/* =========================================================
   SplitRush landing page behaviour (adapted from design/script.js)
   1. Rotating service name (live service names from the server)
   2. Offers: category pills, hero search, show more — on server-rendered cards
   3. How-it-works switch (join / host)
   5. Nav shadow, and the hero search sticking under the nav while scrolling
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
  const searchInput = $('#site-search-input');
  const selectedChip = $('.chips--cats .chip[aria-selected="true"]');
  const state = {
    category: selectedChip ? selectedChip.dataset.cat : 'all',
    query: searchInput ? searchInput.value.trim().toLowerCase() : '',
    sort: 'filling',
    limit: PAGE_SIZE,
  };

  // Sort dropdown: fullest listings first (fewest seats left), cheapest, or biggest saving.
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
    empty.hidden = list.length > 0;
    moreWrap.hidden = list.length <= state.limit;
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

  // The pills sit in the hero, above the offers: after picking one, bring the results into view if they
  // are off screen (the same as pressing Enter in the search).
  $$('.chips--cats .chip').forEach((b) => b.addEventListener('click', () => {
    setCategory(b.dataset.cat);
    if ($('#grid').getBoundingClientRect().top > window.innerHeight - 160) $('#offers').scrollIntoView({ behavior: scrollBehavior });
  }));
  // Footer category links: filter in place instead of reloading
  $$('[data-jump-cat]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    setCategory(a.dataset.jumpCat, { scroll: false });
    $('#offers').scrollIntoView({ behavior: scrollBehavior });
  }));
  // Cards keep the "filling fast" order; a Sort menu (#sort) is used only if the page has one.
  const sortSelect = $('#sort');
  if (sortSelect) sortSelect.addEventListener('change', (e) => { state.sort = sorters[e.target.value] ? e.target.value : 'filling'; state.limit = PAGE_SIZE; render(); });
  $('#more').addEventListener('click', () => { state.limit += PAGE_SIZE; render(); });

  // Search: the hero search bar filters the cards as you type; Enter shows the results.
  const offers = $('#offers');
  const showResults = () => offers.scrollIntoView({ behavior: scrollBehavior });
  searchInput.addEventListener('input', debounce(() => {
    state.query = searchInput.value.trim().toLowerCase();
    state.limit = PAGE_SIZE;
    render();
  }, 150));
  $('#site-search').addEventListener('submit', (e) => {
    e.preventDefault();
    state.query = searchInput.value.trim().toLowerCase();
    state.limit = PAGE_SIZE;
    const url = new URL(window.location.href);
    if (!state.query && url.searchParams.has('search')) {
      // The server narrowed the list for ?search=; an empty search reloads the full list.
      url.searchParams.delete('search');
      window.location.assign(url.pathname + url.search + '#offers');
      return;
    }
    render();
    showResults();
  });

  // "/" jumps to the search bar
  document.addEventListener('keydown', (e) => {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)
      || document.querySelector('dialog[open]');
    if (e.key === '/' && !typing) { e.preventDefault(); searchInput.focus(); }
  });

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

  /* 5. NAV SHADOW ------------------------------------------------------------------------------ */
  const nav = $('#nav');
  window.addEventListener('scroll', () => nav.classList.toggle('is-scrolled', window.scrollY > 8), { passive: true });

  /* 5b. STICKY HERO SEARCH ---------------------------------------------------------------------
     Once the search would scroll under the nav it is fixed just below it (.is-stuck); a spacer of the
     same height (margin included) holds its place so the page doesn't jump. It returns when the
     spacer comes back into view. */
  const search = $('#site-search.site-search--hero');
  if (search && nav) {
    const GAP = 10;
    const spacer = document.createElement('div');
    spacer.className = 'site-search-spacer';
    spacer.setAttribute('aria-hidden', 'true');
    spacer.hidden = true;
    search.before(spacer);
    let stuck = false;
    let margin = 0;
    let ticking = false;
    const update = () => {
      ticking = false;
      const limit = nav.getBoundingClientRect().bottom + GAP;
      const naturalTop = stuck ? spacer.getBoundingClientRect().top + margin : search.getBoundingClientRect().top;
      if (!stuck && naturalTop <= limit) {
        margin = parseFloat(getComputedStyle(search).marginTop) || 0;
        spacer.style.height = `${search.offsetHeight + margin}px`;
        spacer.hidden = false;
        stuck = true;
        search.classList.add('is-stuck');
      } else if (stuck && naturalTop > limit) {
        stuck = false;
        spacer.hidden = true;
        search.classList.remove('is-stuck');
      }
      if (stuck) search.style.setProperty('--stick-top', `${Math.round(limit)}px`);
    };
    const schedule = () => { if (!ticking) { ticking = true; window.requestAnimationFrame(update); } };
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', () => {
      if (stuck) { stuck = false; spacer.hidden = true; search.classList.remove('is-stuck'); }
      schedule();
    });
    update();
  }
})();

/* 6. WHY PEOPLE LOVE SPLITRUSH — sideways cards ------------------------------------------------
   Swipe / trackpad / keyboard scroll natively (scroll-snap). The arrows move one card at a time;
   "previous" is hidden at the start and "next" at the end. */
(() => {
  const track = document.querySelector('[data-adv-track]');
  if (!track) return;
  const prev = document.querySelector('[data-adv-prev]');
  const next = document.querySelector('[data-adv-next]');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const step = () => {
    const card = track.querySelector('.adv__card');
    const gap = parseFloat(getComputedStyle(track).columnGap) || 0;
    return card ? card.getBoundingClientRect().width + gap : track.clientWidth;
  };
  const go = (direction) => track.scrollBy({ left: direction * step(), behavior: reduceMotion ? 'auto' : 'smooth' });

  function update() {
    const max = track.scrollWidth - track.clientWidth;
    const atStart = track.scrollLeft <= 4;
    const atEnd = track.scrollLeft >= max - 4;
    // Keep keyboard focus on a visible arrow when the one it was on disappears.
    if (atEnd && document.activeElement === next) prev.focus();
    if (atStart && document.activeElement === prev) next.focus();
    prev.hidden = atStart;
    next.hidden = atEnd || max <= 4;
  }

  prev.addEventListener('click', () => go(-1));
  next.addEventListener('click', () => go(1));
  track.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight') { event.preventDefault(); go(1); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); go(-1); }
  });
  track.addEventListener('scroll', update, { passive: true });
  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(update, 100); });
  update();
})();

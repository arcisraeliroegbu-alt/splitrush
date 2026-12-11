// "Explore subs": every published listing from /api/subscriptions, filtered by category and search,
// and (from a search suggestion, search-suggest.js) by service and seller: ?service=<slug>&source=
// official (SplitRush Official Store) | verified (verified member sellers).
// Categories are rendered server-side from the categories table; nothing here is hardcoded.
(() => {
  const page = document.querySelector('[data-subs-catalog]');
  if (!page || !window.SplitRushDashboard) return;
  const { normalize, requestJson, makeText, fillOffers } = window.SplitRushDashboard;

  const CATALOG_LIMIT = 200; // server-side maximum for GET /api/subscriptions
  const grid = document.getElementById('subs-grid');
  const searchForm = document.getElementById('search-form');
  const searchInput = document.getElementById('search-input');
  const status = document.querySelector('[data-offers-status]');
  const heading = document.querySelector('[data-subs-heading]');
  const count = document.querySelector('[data-subs-count]');
  const categoryList = document.querySelector('[data-category-list]');
  const categoryButtons = categoryList ? [...categoryList.querySelectorAll('[data-category]')] : [];

  let listings = [];
  let loaded = false;
  let activeCategory = '';
  let query = '';
  let serviceSlug = '';        // set by a suggestion; dropped as soon as the search text changes
  let serviceName = '';
  let source = '';             // '' | 'official' | 'verified'
  const SOURCES = { official: 'SplitRush', verified: 'Verified Sellers' };
  const sourceNote = document.querySelector('[data-source-filter]');
  const sourceName = document.querySelector('[data-source-name]');

  const fromSource = (listing) => !source
    || (source === 'official' && listing.ownership_type === 'official')
    || (source === 'verified' && listing.ownership_type === 'member' && listing.verification_status === 'verified');

  const categoryName = (id) => {
    if (!id) return '';
    const button = categoryButtons.find((item) => item.dataset.category === id);
    return button ? button.dataset.categoryName || '' : '';
  };

  function matchesSearch(listing) {
    if (serviceSlug) return listing.service_slug === serviceSlug;
    if (!query) return true;
    return normalize(`${listing.title} ${listing.service_name} ${listing.plan_name || ''} ${listing.category_name || ''}`).includes(query);
  }

  function emptyMessage() {
    const name = categoryName(activeCategory);
    const typed = searchInput.value.trim();
    if (source && typed) return `No ${SOURCES[source]} listings match “${typed}”.`;
    if (source) return `No ${SOURCES[source]} listings are available right now.`;
    if (typed && name) return `No ${name} subscriptions match “${typed}”.`;
    if (typed) return `No subscriptions match “${typed}”.`;
    if (name) return `No ${name} subscriptions are available right now.`;
    return 'No subscriptions are available right now. Check back soon.';
  }

  function render() {
    if (!loaded) return;
    const visible = listings.filter((listing) => (!activeCategory || listing.category_id === activeCategory) && fromSource(listing) && matchesSearch(listing));
    sourceNote.hidden = !source;
    sourceName.textContent = SOURCES[source] || '';
    heading.textContent = activeCategory ? categoryName(activeCategory) : 'All subscriptions';
    count.textContent = visible.length ? `${visible.length} available` : '';
    fillOffers(grid, visible, emptyMessage());
  }

  function selectCategory(id, { updateUrl = true } = {}) {
    activeCategory = id;
    categoryButtons.forEach((button) => button.setAttribute('aria-selected', String(button.dataset.category === id)));
    if (updateUrl) {
      const url = new URL(window.location.href);
      const selected = categoryButtons.find((button) => button.dataset.category === id);
      if (selected && selected.dataset.categorySlug) url.searchParams.set('category', selected.dataset.categorySlug);
      else url.searchParams.delete('category');
      window.history.replaceState(null, '', url);
    }
    render();
  }

  async function load() {
    status.textContent = 'Loading subscriptions…';
    grid.replaceChildren(makeText('p', 'dashboard-empty', 'Loading subscriptions…'));
    try {
      const body = await requestJson(`/api/subscriptions?limit=${CATALOG_LIMIT}`);
      listings = Array.isArray(body) ? body : [];
      loaded = true;
      status.textContent = '';
      render();
    } catch (error) {
      status.textContent = '';
      const failure = makeText('div', 'dashboard-empty', `Subscriptions could not be loaded. ${error.message}`);
      const retry = makeText('button', 'button button--secondary subs-retry', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', load, { once: true });
      failure.append(retry);
      grid.replaceChildren(failure);
    }
  }

  categoryList?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-category]');
    if (button) selectCategory(button.dataset.category);
  });

  // Keeps ?service= and ?source= in the address bar in step with the filters (category is handled above).
  function syncUrl() {
    const url = new URL(window.location.href);
    if (serviceSlug) url.searchParams.set('service', serviceSlug); else url.searchParams.delete('service');
    if (source) url.searchParams.set('source', source); else url.searchParams.delete('source');
    window.history.replaceState(null, '', url);
  }

  // A suggestion was chosen: that service, from that kind of seller.
  searchInput.addEventListener('splitrush:suggest-select', (event) => {
    event.preventDefault();                       // stay on this page
    const { slug, name, source: chosen } = event.detail;
    serviceSlug = slug;
    serviceName = name;
    source = SOURCES[chosen] ? chosen : '';
    searchInput.value = name;
    query = normalize(name);
    syncUrl();
    render();
    grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  sourceNote.querySelector('[data-source-clear]').addEventListener('click', () => {
    source = '';
    syncUrl();
    render();
  });

  searchInput.addEventListener('input', () => {
    if (serviceSlug && searchInput.value.trim() !== serviceName) { serviceSlug = ''; syncUrl(); }
    query = normalize(searchInput.value);
    render();
  });
  searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    query = normalize(searchInput.value);
    render();
    grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  const initialSlug = new URL(window.location.href).searchParams.get('category');
  const initialButton = initialSlug && categoryButtons.find((button) => button.dataset.categorySlug === initialSlug);
  if (initialButton) {
    selectCategory(initialButton.dataset.category, { updateUrl: false });
    initialButton.scrollIntoView({ block: 'nearest', inline: 'center' });
  }

  // Arriving from a suggestion on another page (e.g. the landing search): /home/explore?service=…&source=…
  const params = new URL(window.location.href).searchParams;
  if (SOURCES[params.get('source')]) source = params.get('source');
  const initialService = params.get('service');
  if (initialService && /^[a-z0-9-]{1,100}$/.test(initialService)) serviceSlug = initialService;

  load().then(() => {
    if (!serviceSlug) return;
    const match = listings.find((listing) => listing.service_slug === serviceSlug);
    serviceName = match ? match.service_name : serviceSlug;
    searchInput.value = serviceName;
    query = normalize(serviceName);
  });
})();

// "Explore subs": every published listing from /api/subscriptions, filtered by category and search.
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

  const categoryName = (id) => {
    if (!id) return '';
    const button = categoryButtons.find((item) => item.dataset.category === id);
    return button ? button.dataset.categoryName || '' : '';
  };

  function matchesSearch(listing) {
    if (!query) return true;
    return normalize(`${listing.title} ${listing.service_name} ${listing.plan_name || ''} ${listing.category_name || ''}`).includes(query);
  }

  function emptyMessage() {
    const name = categoryName(activeCategory);
    const typed = searchInput.value.trim();
    if (typed && name) return `No ${name} subscriptions match “${typed}”.`;
    if (typed) return `No subscriptions match “${typed}”.`;
    if (name) return `No ${name} subscriptions are available right now.`;
    return 'No subscriptions are available right now. Check back soon.';
  }

  function render() {
    if (!loaded) return;
    const visible = listings.filter((listing) => (!activeCategory || listing.category_id === activeCategory) && matchesSearch(listing));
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

  searchInput.addEventListener('input', () => {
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

  load();
})();

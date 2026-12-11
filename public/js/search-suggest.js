// Search suggestions under an existing search bar (landing hero, Explore subs). One component for both:
// any <input data-suggest> inside a <form> gets a dropdown of matching services in two groups,
// "SplitRush" (Official Store) and "Verified Sellers", from GET /api/services/suggestions (the server
// applies every listing/seller rule; nothing is decided here). Choosing one fires a cancelable
// `splitrush:suggest-select` event on the input ({ slug, name, source }); if no page script handles
// it, the browser goes to Explore subs with that service and seller filter.
// Every name is inserted as text (never innerHTML).
(() => {
  const GROUPS = [['official', 'SplitRush'], ['verified', 'Verified Sellers']];
  const DEBOUNCE_MS = 200;
  const cache = new Map();                  // query → response (shared by every search bar on the page)
  let uid = 0;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // "Netflix" + "net" → <mark>Net</mark>flix, built from text nodes.
  function highlighted(name, query) {
    const span = el('span', 'suggest__name');
    const at = name.toLowerCase().indexOf(query.toLowerCase());
    if (at < 0 || !query) { span.textContent = name; return span; }
    span.append(document.createTextNode(name.slice(0, at)), el('mark', 'suggest__match', name.slice(at, at + query.length)),
      document.createTextNode(name.slice(at + query.length)));
    return span;
  }

  function logo(item) {
    const box = el('span', 'suggest__logo');
    box.setAttribute('aria-hidden', 'true');
    const letter = () => { box.replaceChildren(document.createTextNode(item.name.charAt(0).toUpperCase())); box.classList.add('suggest__logo--letter'); };
    if (!item.logoPath) { letter(); return box; }
    const img = el('img');
    img.src = item.logoPath;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', letter, { once: true });
    box.append(img);
    return box;
  }

  function attach(input) {
    if (input.dataset.suggestReady) return;            // never wire the same bar twice
    input.dataset.suggestReady = '1';
    const form = input.closest('form') || input.parentElement;
    form.classList.add('suggest-host');
    const id = `suggest-${(uid += 1)}`;
    const panel = el('div', 'suggest');
    panel.id = id;
    panel.hidden = true;
    panel.setAttribute('role', 'listbox');
    panel.setAttribute('aria-label', 'Search suggestions');
    form.append(panel);
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', id);
    input.setAttribute('aria-expanded', 'false');

    let timer = null;
    let controller = null;
    let options = [];                                  // [{ node, item, source }]
    let active = -1;
    let shownFor = '';

    const close = () => {
      panel.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      active = -1;
    };
    const open = () => {
      panel.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    };
    const setActive = (index) => {
      options.forEach((option, i) => option.node.setAttribute('aria-selected', String(i === index)));
      active = index;
      if (index >= 0) {
        input.setAttribute('aria-activedescendant', options[index].node.id);
        options[index].node.scrollIntoView({ block: 'nearest' });
      } else input.removeAttribute('aria-activedescendant');
    };
    const message = (text) => {
      options = [];
      active = -1;
      panel.replaceChildren(el('p', 'suggest__note', text));
      open();
    };

    function choose(option) {
      close();
      const detail = { slug: option.item.slug, name: option.item.name, source: option.source };
      const proceed = input.dispatchEvent(new CustomEvent('splitrush:suggest-select', { detail, bubbles: true, cancelable: true }));
      if (!proceed) return;                            // the page handled it (Explore subs)
      const url = new URL('/home/explore', window.location.origin);
      url.searchParams.set('service', detail.slug);
      url.searchParams.set('source', detail.source);
      window.location.assign(url.pathname + url.search);
    }

    function render(query, data) {
      shownFor = query;
      options = [];
      active = -1;
      const parts = [];
      GROUPS.forEach(([source, title]) => {
        const items = (data && data[source]) || [];
        if (!items.length) return;                     // no empty headings
        const group = el('div', 'suggest__group');
        group.setAttribute('role', 'group');
        const heading = el('p', 'suggest__heading', title);
        heading.id = `${id}-${source}`;
        group.setAttribute('aria-labelledby', heading.id);
        group.append(heading);
        items.forEach((item) => {
          const node = el('div', 'suggest__option');
          node.id = `${id}-${source}-${item.slug}`;
          node.setAttribute('role', 'option');
          node.setAttribute('aria-selected', 'false');
          node.append(logo(item), highlighted(item.name, query));
          const option = { node, item, source };
          const index = options.length;
          node.addEventListener('mousemove', () => { if (active !== index) setActive(index); });
          node.addEventListener('mousedown', (event) => event.preventDefault());   // keep focus in the field
          node.addEventListener('click', () => choose(option));
          options.push(option);
          group.append(node);
        });
        parts.push(group);
      });
      if (!parts.length) { message('No matching services found'); return; }
      panel.replaceChildren(...parts);
      open();
    }

    async function lookup(query) {
      if (cache.has(query)) { render(query, cache.get(query)); return; }
      if (controller) controller.abort();
      controller = new AbortController();
      if (panel.hidden || !options.length) message('Searching…');
      try {
        const response = await fetch(`/api/services/suggestions?q=${encodeURIComponent(query)}`,
          { headers: { Accept: 'application/json' }, credentials: 'same-origin', signal: controller.signal });
        if (!response.ok) throw new Error(String(response.status));
        const data = await response.json();
        cache.set(query, data);
        if (input.value.trim() === query) render(query, data);   // ignore answers to old text
      } catch (error) {
        if (error.name === 'AbortError') return;
        if (input.value.trim() === query) message('Suggestions aren’t available right now.');
      }
    }

    input.addEventListener('input', () => {
      clearTimeout(timer);
      const query = input.value.trim();
      if (!query) {                                    // cleared (typing or the field's ✕)
        if (controller) controller.abort();
        shownFor = '';
        panel.replaceChildren();
        close();
        return;
      }
      timer = setTimeout(() => lookup(query), cache.has(query) ? 0 : DEBOUNCE_MS);
    });

    input.addEventListener('focus', () => {
      const query = input.value.trim();
      if (query && query === shownFor && panel.childElementCount) open();
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (!panel.hidden) { event.preventDefault(); close(); }   // keep the typed text
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (panel.hidden) {
          if (input.value.trim() && input.value.trim() === shownFor && panel.childElementCount) open();
          else return;
        }
        if (!options.length) return;
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActive(active < 0 ? (step > 0 ? 0 : options.length - 1) : (active + step + options.length) % options.length);
        return;
      }
      if (event.key === 'Enter' && !panel.hidden && active >= 0) {
        event.preventDefault();                        // choose the highlighted service, don't submit
        choose(options[active]);
      }
    });

    form.addEventListener('submit', close);
    document.addEventListener('pointerdown', (event) => {
      if (!panel.hidden && !form.contains(event.target)) close();
    });
  }

  document.querySelectorAll('input[data-suggest]').forEach(attach);
})();

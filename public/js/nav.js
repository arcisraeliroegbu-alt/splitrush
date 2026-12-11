(() => {
  const header = document.querySelector('.site-header');
  if (header) {
    let ticking = false;
    const updateHeaderShadow = () => {
      header.classList.toggle('is-scrolled', window.scrollY > 0);
      ticking = false;
    };
    window.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(updateHeaderShadow);
    }, { passive: true });
    updateHeaderShadow();
  }

  const toggle = document.querySelector('.nav-toggle');
  const menu = document.getElementById('nav-menu');
  if (toggle && menu) {
    toggle.addEventListener('click', () => {
      const open = menu.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', String(open));
    });
  }

  const search = document.querySelector('.nav-search');
  const input = search?.querySelector('input[name="search"]');
  let currentExample = search?.querySelector('[data-search-current]');
  let nextExample = search?.querySelector('[data-search-next]');
  if (!search || !input || !currentExample || !nextExample) return;

  const examples = ['CapCut', 'Netflix', 'ChatGPT', 'Spotify', 'Canva', 'Subscriptions you love'];
  let current = 0;
  input.addEventListener('input', () => {
    search.classList.toggle('has-value', input.value.length > 0);
  });
  window.setInterval(() => {
    if (input.value || document.activeElement === input || document.hidden) return;
    current = (current + 1) % examples.length;
    nextExample.textContent = examples[current];
    window.requestAnimationFrame(() => {
      nextExample.classList.add('is-entering');
      currentExample.classList.add('is-leaving');
      window.setTimeout(() => {
        search.classList.add('is-resetting');
        currentExample.classList.remove('is-current', 'is-leaving');
        nextExample.classList.remove('is-entering');
        nextExample.classList.add('is-current');
        const previousExample = currentExample;
        currentExample = nextExample;
        nextExample = previousExample;
        window.requestAnimationFrame(() => search.classList.remove('is-resetting'));
      }, 340);
    });
  }, 2600);
})();

// Landing / info-page dropdowns (views/partials/site-nav.ejs): one menu open at a time; closes on
// Escape, an outside click or choosing a link. On phones the Menu button shows the three groups.
(() => {
  const nav = document.querySelector('#nav');
  if (!nav) return;
  const triggers = [...nav.querySelectorAll('[data-nav-trigger]')];
  const burger = nav.querySelector('[data-nav-burger]');
  const panel = nav.querySelector('[data-nav-panel]');
  if (!triggers.length) return;

  const setOpen = (trigger, open) => {
    trigger.setAttribute('aria-expanded', String(open));
    document.getElementById(trigger.getAttribute('aria-controls')).hidden = !open;
  };
  const closeAll = (except) => triggers.forEach((t) => { if (t !== except) setOpen(t, false); });
  const setPanel = (open) => {
    if (!burger) return;
    burger.setAttribute('aria-expanded', String(open));
    panel.classList.toggle('is-open', open);
    if (!open) closeAll();
  };

  triggers.forEach((trigger) => {
    trigger.addEventListener('click', () => {
      const open = trigger.getAttribute('aria-expanded') !== 'true';
      closeAll(trigger);
      setOpen(trigger, open);
    });
  });
  burger?.addEventListener('click', () => setPanel(burger.getAttribute('aria-expanded') !== 'true'));

  document.addEventListener('click', (event) => {
    if (nav.contains(event.target) && !event.target.closest('.nav__menu a')) return;
    closeAll();
    setPanel(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = triggers.find((t) => t.getAttribute('aria-expanded') === 'true');
    if (open) { setOpen(open, false); open.focus(); return; }
    if (burger?.getAttribute('aria-expanded') === 'true') { setPanel(false); burger.focus(); }
  });
})();

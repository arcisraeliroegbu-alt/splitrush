// Information pages: a link to a question (/faqs#withdrawals) opens that answer and scrolls to it.
(() => {
  const openFromHash = () => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (!id) return;
    const target = document.getElementById(id);
    if (target && target.tagName === 'DETAILS') {
      target.open = true;
      target.scrollIntoView({ block: 'start' });
    }
  };
  openFromHash();
  window.addEventListener('hashchange', openFromHash);
})();

// Legal pages on phones and tablets: the "Contents" pill (views/partials/legal-head.ejs) opens the list of
// sections. It closes after choosing one, on an outside tap and on Escape.
(() => {
  const toc = document.querySelector('[data-legal-toc]');
  const toggle = toc?.querySelector('[data-legal-toc-toggle]');
  if (!toggle) return;
  const list = document.getElementById(toggle.getAttribute('aria-controls'));
  const isOpen = () => toggle.getAttribute('aria-expanded') === 'true';
  const setOpen = (open) => {
    toggle.setAttribute('aria-expanded', String(open));
    toc.classList.toggle('is-open', open);
    // Opened before the pill has reached the top: keep the whole list on the screen (it scrolls inside).
    if (open) list.style.maxHeight = `${Math.max(220, window.innerHeight - toggle.getBoundingClientRect().bottom - 24)}px`;
  };
  toggle.addEventListener('click', () => setOpen(!isOpen()));
  document.addEventListener('click', (event) => {
    if (!isOpen() || toggle.contains(event.target)) return;
    if (!toc.contains(event.target) || event.target.closest('a')) setOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen()) { setOpen(false); toggle.focus(); }
  });
})();

(() => {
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
  const placeholder = search?.querySelector('.nav-search__placeholder');
  if (!search || !input || !placeholder) return;

  const examples = ['CapCut', 'Netflix', 'ChatGPT', 'Spotify', 'Canva', 'Subscriptions you love'];
  let current = 0;
  window.setInterval(() => {
    if (input.value) return;
    current = (current + 1) % examples.length;
    search.classList.add('is-changing');
    window.setTimeout(() => {
      const text = `Try searching for ${examples[current]}`;
      input.placeholder = text;
      placeholder.textContent = text;
      window.requestAnimationFrame(() => search.classList.remove('is-changing'));
    }, 180);
  }, 2400);
})();

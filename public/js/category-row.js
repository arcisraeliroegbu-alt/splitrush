// Category pill row (DESIGN.md §5.4), shared by the landing page and My subs.
// One line that scrolls sideways (touch, trackpad, mouse drag, arrow keys); the ‹ › buttons appear
// only when there is more to scroll that way. Selecting a pill is handled by each page's own script.
(() => {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const behavior = reduceMotion ? 'auto' : 'smooth';

  document.querySelectorAll('.cats').forEach((cats) => {
    const row = cats.querySelector('.chips--cats');
    const prevBtn = cats.querySelector('.cats__arrow--prev');
    const nextBtn = cats.querySelector('.cats__arrow--next');
    if (!row || !prevBtn || !nextBtn) return;

    const updateArrows = () => {
      const max = row.scrollWidth - row.clientWidth;
      prevBtn.hidden = row.scrollLeft <= 4;
      nextBtn.hidden = row.scrollLeft >= max - 4;
    };
    const step = () => Math.max(160, row.clientWidth * 0.7);
    prevBtn.addEventListener('click', () => row.scrollBy({ left: -step(), behavior }));
    nextBtn.addEventListener('click', () => row.scrollBy({ left: step(), behavior }));
    row.addEventListener('scroll', updateArrows, { passive: true });
    let resizeTimer;
    window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(updateArrows, 100); });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') { e.preventDefault(); row.scrollBy({ left: 160 }); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); row.scrollBy({ left: -160 }); }
    });

    // Mouse drag (touch screens already scroll natively)
    let drag = null;
    row.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      drag = { x: e.clientX, left: row.scrollLeft, moved: false };
    });
    window.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) > 5) { drag.moved = true; row.classList.add('is-dragging'); }
      if (drag.moved) row.scrollLeft = drag.left - dx;
    });
    window.addEventListener('pointerup', () => {
      if (!drag) return;
      if (drag.moved) setTimeout(() => row.classList.remove('is-dragging'), 0);
      drag = null;
    });

    // Keep the selected pill in view when a page selects one.
    row.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (chip) chip.scrollIntoView({ behavior, block: 'nearest', inline: 'center' });
    });

    updateArrows();
  });
})();

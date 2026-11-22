(() => {
  document.querySelectorAll('.category-carousel').forEach((carousel) => {
    const track = carousel.querySelector('.category-grid');
    const previous = carousel.querySelector('[data-category-prev]');
    const next = carousel.querySelector('[data-category-next]');
    if (!track) return;

    const updateControls = () => {
      if (previous) previous.disabled = track.scrollLeft <= 4;
      if (next) next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4;
    };
    const scrollCategories = (direction) => {
      track.scrollBy({ left: Math.max(220, track.clientWidth * 0.7) * direction, behavior: 'smooth' });
    };
    previous?.addEventListener('click', () => scrollCategories(-1));
    next?.addEventListener('click', () => scrollCategories(1));
    track.addEventListener('scroll', updateControls, { passive: true });
    track.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') { event.preventDefault(); scrollCategories(-1); }
      if (event.key === 'ArrowRight') { event.preventDefault(); scrollCategories(1); }
    });
    window.addEventListener('resize', updateControls);
    updateControls();
  });

  document.querySelectorAll('[data-carousel]').forEach((carousel) => {
    const track = carousel.querySelector('.listing-track');
    const previous = carousel.querySelector('[data-carousel-prev]');
    const next = carousel.querySelector('[data-carousel-next]');
    if (!track) return;

    const updateControls = () => {
      if (previous) previous.disabled = track.scrollLeft <= 4;
      if (next) next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4;
    };
    const scrollByCard = (direction) => {
      const card = track.querySelector('.listing-card');
      const distance = card ? card.getBoundingClientRect().width + 20 : track.clientWidth * 0.8;
      track.scrollBy({ left: distance * direction, behavior: 'smooth' });
    };
    previous?.addEventListener('click', () => scrollByCard(-1));
    next?.addEventListener('click', () => scrollByCard(1));
    track.addEventListener('scroll', updateControls, { passive: true });
    carousel.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') { event.preventDefault(); scrollByCard(-1); }
      if (event.key === 'ArrowRight') { event.preventDefault(); scrollByCard(1); }
    });
    window.addEventListener('resize', updateControls);
    updateControls();
  });

  document.querySelectorAll('[data-join-id]').forEach((button) => {
    button.addEventListener('click', async () => {
      const csrf = document.cookie.split('; ').find((row) => row.startsWith('csrf_token='))?.split('=')[1];
      button.disabled = true;
      button.textContent = 'Joining...';
      try {
        const response = await fetch('/api/subscriptions/' + encodeURIComponent(button.dataset.joinId) + '/join', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrf || '',
            'Idempotency-Key': crypto.randomUUID(),
          },
          body: '{}',
        });
        const body = await response.json();
        if (response.status === 401) {
          document.querySelector('[data-auth="login"]')?.click();
          return;
        }
        if (!response.ok) throw new Error(body.message || 'Could not join this listing');
        if (body.checkoutUrl) {
          window.location.href = body.checkoutUrl;
        } else {
          button.textContent = 'Request Sent';
        }
      } catch (error) {
        button.textContent = 'Try Again';
        button.disabled = false;
        button.title = error.message;
      }
    });
  });
})();

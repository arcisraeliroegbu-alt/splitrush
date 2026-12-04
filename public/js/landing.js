(() => {
  document.querySelectorAll('.category-chip__icon img').forEach((icon) => {
    const hideMissingIcon = () => { icon.hidden = true; };
    icon.addEventListener('error', hideMissingIcon, { once: true });
    if (icon.complete && icon.naturalWidth === 0) hideMissingIcon();
  });

  document.querySelectorAll('[data-promo-carousel]').forEach((carousel) => {
    const track = carousel.querySelector('[data-promo-track]');
    const slides = Array.from(carousel.querySelectorAll('[data-promo-slide]'));
    const next = carousel.querySelector('[data-promo-next]');
    const counter = carousel.parentElement.querySelector('[data-promo-count]');
    if (!track || !slides.length || !next || !counter) return;

    let activeIndex = 0;
    let scrollFrame = 0;
    const updateEndSpace = () => {
      const lastSlide = slides[slides.length - 1];
      const trackStyles = window.getComputedStyle(track);
      const gap = parseFloat(trackStyles.columnGap) || 0;
      const paddingRight = parseFloat(trackStyles.paddingRight) || 0;
      const endSpace = Math.max(0, track.clientWidth - lastSlide.getBoundingClientRect().width - gap - paddingRight);
      track.style.setProperty('--promo-end-space', `${endSpace}px`);
    };
    const updateActiveSlide = () => {
      scrollFrame = 0;
      const trackStart = track.getBoundingClientRect().left + track.clientLeft;
      let closestIndex = 0;
      let closestDistance = Infinity;
      slides.forEach((slide, index) => {
        const distance = Math.abs(slide.getBoundingClientRect().left - trackStart);
        if (distance < closestDistance) {
          closestIndex = index;
          closestDistance = distance;
        }
      });
      activeIndex = closestIndex;
      counter.textContent = `${activeIndex + 1} / ${slides.length}`;
      next.disabled = activeIndex === slides.length - 1;
    };
    const scheduleActiveSlideUpdate = () => {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(updateActiveSlide);
    };
    const showSlide = (index, behavior = 'smooth') => {
      activeIndex = Math.max(0, Math.min(slides.length - 1, index));
      const trackStart = track.getBoundingClientRect().left + track.clientLeft;
      const left = slides[activeIndex].getBoundingClientRect().left - trackStart + track.scrollLeft;
      track.scrollTo({ left, behavior });
      counter.textContent = `${activeIndex + 1} / ${slides.length}`;
      next.disabled = activeIndex === slides.length - 1;
    };

    next.addEventListener('click', () => showSlide(activeIndex + 1));
    track.addEventListener('scroll', scheduleActiveSlideUpdate, { passive: true });
    carousel.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        showSlide(activeIndex + 1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        showSlide(activeIndex - 1);
      }
    });

    let hovered = false;
    let focused = false;
    const isPaused = () => hovered || focused;
    carousel.addEventListener('mouseenter', () => { hovered = true; });
    carousel.addEventListener('mouseleave', () => { hovered = false; });
    carousel.addEventListener('focusin', () => { focused = true; });
    carousel.addEventListener('focusout', (event) => {
      if (!carousel.contains(event.relatedTarget)) focused = false;
    });
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      window.setInterval(() => {
        if (!isPaused() && !document.hidden && activeIndex < slides.length - 1) showSlide(activeIndex + 1);
      }, 6500);
    }

    updateEndSpace();
    updateActiveSlide();
    window.addEventListener('resize', () => {
      updateEndSpace();
      showSlide(activeIndex, 'auto');
    });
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

  const openLogin = () => document.querySelector('[data-auth="login"]')?.click();
  const csrfHeader = () => {
    const cookie = document.cookie.split('; ').find((row) => row.startsWith('csrf_token='));
    return cookie ? decodeURIComponent(cookie.slice('csrf_token='.length)) : '';
  };
  const setBookmark = (button, saved) => {
    button.setAttribute('aria-pressed', String(saved));
    button.textContent = saved ? 'Saved' : 'Save';
  };

  document.querySelectorAll('[data-bookmark-id]').forEach((button) => {
    button.addEventListener('click', async () => {
      button.disabled = true;
      const saved = button.getAttribute('aria-pressed') === 'true';
      try {
        const response = await fetch(`/api/subscriptions/${encodeURIComponent(button.dataset.bookmarkId)}/bookmark`, {
          method: saved ? 'DELETE' : 'PUT',
          credentials: 'same-origin',
          headers: { 'X-CSRF-Token': csrfHeader() },
        });
        if (response.status === 401) {
          openLogin();
          return;
        }
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body.error || 'Could not update saved listings');
        }
        setBookmark(button, !saved);
      } catch (error) {
        button.title = error.message;
      } finally {
        button.disabled = false;
      }
    });
  });

  if (document.querySelector('[data-bookmark-id]')) {
    fetch('/api/subscriptions/bookmarks', { credentials: 'same-origin' })
      .then(async (response) => {
        if (response.status === 401) return [];
        if (!response.ok) throw new Error('Could not load saved listings');
        return response.json();
      })
      .then((bookmarks) => {
        const savedIds = new Set(bookmarks.map((listing) => listing.id));
        document.querySelectorAll('[data-bookmark-id]').forEach((button) => {
          setBookmark(button, savedIds.has(button.dataset.bookmarkId));
        });
      })
      .catch(() => {
        document.querySelectorAll('[data-bookmark-id]').forEach((button) => {
          button.title = 'Could not load saved listings';
        });
      });
  }

  document.querySelectorAll('[data-share-listing]').forEach((button) => {
    button.addEventListener('click', async () => {
      const url = new URL(`/subscriptions/${encodeURIComponent(button.dataset.shareListing)}`, window.location.origin).href;
      try {
        if (navigator.share) await navigator.share({ title: 'SplitRush subscription listing', url });
        else {
          await navigator.clipboard.writeText(url);
          button.textContent = 'Copied';
          window.setTimeout(() => { button.textContent = 'Share'; }, 1800);
        }
      } catch (error) {
        if (error.name !== 'AbortError') button.title = 'Could not share this listing';
      }
    });
  });
})();

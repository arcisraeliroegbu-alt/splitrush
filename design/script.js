/* =========================================================
   Reosplit — Landing page behaviour
   1. Rotating service name
   2. Offers grid: categories, nav search, sort, show more
   3. How-it-works switch (join / host)
   4. Host payback calculator
   5. Small things (nav shadow, footer year)
   ========================================================= */
{
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const naira = (n) => "₦" + Math.round(n).toLocaleString("en-NG");
  const escapeHTML = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  /* ---------------------------------------------------------
     SAMPLE DATA — prices and seats are placeholders.
     Replace with your API, e.g. await fetch("/api/offers").then(r => r.json())
     and keep the same field names.
     --------------------------------------------------------- */
  const OFFERS = [
    { id: "0029", service: "Netflix",       plan: "Premium 4K",           category: "streaming",    price: 2200, original: 8500,  seatsTotal: 4, seatsTaken: 2, host: "verified", tile: "#E50914" },
    { id: "0031", service: "Spotify",       plan: "Premium Family",       category: "music",        price: 900,  original: 4400,  seatsTotal: 6, seatsTaken: 5, host: "verified", tile: "#1DB954" },
    { id: "0034", service: "ChatGPT",       plan: "Business",             category: "ai",           price: 9500, original: 48000, seatsTotal: 5, seatsTaken: 3, host: "managed",  tile: "#10A37F" },
    { id: "0036", service: "Canva",         plan: "Teams",                category: "productivity", price: 3000, original: 15000, seatsTotal: 5, seatsTaken: 1, host: "verified", tile: "#7D2AE8" },
    { id: "0040", service: "YouTube",       plan: "Premium Family",       category: "streaming",    price: 900,  original: 4300,  seatsTotal: 6, seatsTaken: 4, host: "verified", tile: "#FF0000" },
    { id: "0042", service: "Microsoft 365", plan: "Family",               category: "productivity", price: 2100, original: 12000, seatsTotal: 6, seatsTaken: 3, host: "managed",  tile: "#0078D4" },
    { id: "0045", service: "Google AI Pro", plan: "Family sharing",       category: "ai",           price: 4200, original: 21000, seatsTotal: 5, seatsTaken: 4, host: "verified", tile: "#1A73E8" },
    { id: "0047", service: "Apple One",     plan: "Family",               category: "music",        price: 1900, original: 9000,  seatsTotal: 6, seatsTaken: 2, host: "verified", tile: "#111111" },
    { id: "0050", service: "Duolingo",      plan: "Max Family",           category: "learning",     price: 1500, original: 7500,  seatsTotal: 6, seatsTaken: 5, host: "verified", tile: "#58CC02" },
    { id: "0052", service: "NordVPN",       plan: "Complete · 6 devices", category: "security",     price: 1200, original: 5800,  seatsTotal: 6, seatsTaken: 2, host: "managed",  tile: "#4687FF" },
    { id: "0055", service: "Prime Video",   plan: "Household",            category: "streaming",    price: 1100, original: 3600,  seatsTotal: 3, seatsTaken: 1, host: "verified", tile: "#00A8E1" },
    { id: "0058", service: "Notion",        plan: "Plus · Team",          category: "productivity", price: 2400, original: 9600,  seatsTotal: 4, seatsTaken: 2, host: "verified", tile: "#111111" },
  ];

  const PAGE_SIZE = 9;
  const state = { category: "all", query: "", sort: "filling", limit: PAGE_SIZE };
  const seatsLeft = (o) => o.seatsTotal - o.seatsTaken;
  const discount = (o) => Math.round((1 - o.price / o.original) * 100);

  /* =========================================================
     1. ROTATING SERVICE NAME
     ========================================================= */
  const rotator = $("#rotator");
  const words = ["Netflix", "Spotify", "ChatGPT", "Canva", "YouTube"];
  let wordIndex = 0;
  if (!reduceMotion) {
    setInterval(() => {
      rotator.classList.add("is-out");
      setTimeout(() => {
        wordIndex = (wordIndex + 1) % words.length;
        rotator.textContent = words[wordIndex];
        rotator.classList.remove("is-out");
      }, 200);
    }, 2600);
  }

  /* =========================================================
     2. OFFERS GRID
     ========================================================= */
  const grid = $("#grid");
  const empty = $("#empty");
  const moreWrap = $("#more-wrap");
  const count = $("#offers-count");

  const ICON_TAG = `<svg class="ico-tag" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.6"/></svg>`;
  const ICON_FLAME = `<svg class="ico-flame" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>`;
  const ICON_CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>`;

  function cardHTML(o, i) {
    const left = seatsLeft(o);
    // Share of seats already taken, drawn as one continuous bar
    const filled = Math.round((o.seatsTaken / o.seatsTotal) * 100);
    const badge = o.host === "managed"
      ? `<span class="badge">${ICON_CHECK}Reosplit managed</span>`
      : `<span class="badge">${ICON_CHECK}Verified host</span>`;
    const hot = left === 1 ? `<span class="hot">${ICON_FLAME}Last seat</span>`
              : left === 2 ? `<span class="hot">${ICON_FLAME}Filling fast</span>` : "";

    return `
      <article class="card" style="--i:${i}">
        <div class="card__top">
          <span class="tile" style="--tile:${escapeHTML(o.tile)}" aria-hidden="true">${escapeHTML(o.service.charAt(0))}</span>
          <div class="card__name">
            <h3>${escapeHTML(o.service)}</h3>
            <p class="card__plan">${escapeHTML(o.plan)}</p>
          </div>
          ${badge}
        </div>

        <div class="price">
          <span class="price__main">
            <strong>${naira(o.price)}</strong><span class="price__per">/mo</span>
            <s>${naira(o.original)}</s>
          </span>
          <em class="price__off">${ICON_TAG}${discount(o)}% off</em>
        </div>

        <div class="seats">
          <div class="seats__row">
            <span class="seats__left">${left} of ${o.seatsTotal} ${o.seatsTotal === 1 ? "seat" : "seats"} left</span>
            ${hot}
          </div>
          <span class="seats__line" role="img" aria-label="${o.seatsTaken} of ${o.seatsTotal} seats taken"><span class="seats__fill" style="width:${filled}%"></span></span>
        </div>

        <a href="/offers/${encodeURIComponent(o.id)}/join" class="btn btn--primary btn--block">Join now</a>
      </article>`;
  }

  function getFiltered() {
    const q = state.query.trim().toLowerCase();
    const list = OFFERS.filter((o) => {
      if (seatsLeft(o) <= 0) return false;
      if (state.category !== "all" && o.category !== state.category) return false;
      return !q || `${o.service} ${o.plan} ${o.category}`.toLowerCase().includes(q);
    });
    const sorters = {
      filling: (a, b) => seatsLeft(a) - seatsLeft(b) || a.price - b.price,
      price: (a, b) => a.price - b.price,
      saving: (a, b) => discount(b) - discount(a),
    };
    return list.sort(sorters[state.sort]);
  }

  function render() {
    const list = getFiltered();
    const open = list.reduce((n, o) => n + seatsLeft(o), 0);
    grid.innerHTML = list.slice(0, state.limit).map(cardHTML).join("");
    empty.hidden = list.length > 0;
    moreWrap.hidden = list.length <= state.limit;
    count.innerHTML = `<b>${list.length} ${list.length === 1 ? "plan" : "plans"}</b> · ${open} open seats`;
  }

  function setCategory(cat) {
    state.category = cat;
    state.limit = PAGE_SIZE;
    $$(".chips--cats .chip").forEach((b) => {
      const on = b.dataset.cat === cat;
      b.setAttribute("aria-selected", String(on));
      // keep the selected pill in view on small screens
      if (on) b.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "nearest", inline: "center" });
    });
    render();
  }

  /* Category row: scrolls sideways on touch, trackpad, arrows, or mouse drag */
  const catRow = $(".chips--cats");
  const prevBtn = $(".cats__arrow--prev");
  const nextBtn = $(".cats__arrow--next");

  function updateArrows() {
    const max = catRow.scrollWidth - catRow.clientWidth;
    prevBtn.hidden = catRow.scrollLeft <= 4;
    nextBtn.hidden = catRow.scrollLeft >= max - 4;
  }
  const step = () => Math.max(160, catRow.clientWidth * 0.7);
  prevBtn.addEventListener("click", () => catRow.scrollBy({ left: -step(), behavior: reduceMotion ? "auto" : "smooth" }));
  nextBtn.addEventListener("click", () => catRow.scrollBy({ left: step(), behavior: reduceMotion ? "auto" : "smooth" }));
  catRow.addEventListener("scroll", updateArrows, { passive: true });
  window.addEventListener("resize", debounce(updateArrows, 100));
  catRow.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight") { e.preventDefault(); catRow.scrollBy({ left: 160 }); }
    if (e.key === "ArrowLeft") { e.preventDefault(); catRow.scrollBy({ left: -160 }); }
  });

  // Mouse drag (touch screens already scroll natively)
  let drag = null;
  catRow.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    drag = { x: e.clientX, left: catRow.scrollLeft, moved: false };
  });
  window.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) > 5) { drag.moved = true; catRow.classList.add("is-dragging"); }
    if (drag.moved) catRow.scrollLeft = drag.left - dx;
  });
  window.addEventListener("pointerup", () => {
    if (!drag) return;
    if (drag.moved) setTimeout(() => catRow.classList.remove("is-dragging"), 0);
    drag = null;
  });
  updateArrows();

  $$(".chips--cats .chip").forEach((b) => b.addEventListener("click", () => setCategory(b.dataset.cat)));
  $$("[data-jump-cat]").forEach((a) => a.addEventListener("click", () => setCategory(a.dataset.jumpCat)));
  $("#sort").addEventListener("change", (e) => { state.sort = e.target.value; render(); });
  $("#more").addEventListener("click", () => { state.limit += PAGE_SIZE; render(); });

  /* Search: icon in the nav opens a drop-down search box */
  const searchInput = $("#search");
  const searchPanel = $("#search-panel");
  const searchToggle = $("#search-toggle");
  const offers = $("#offers");
  const showResults = () => offers.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth" });

  function openSearch() {
    searchPanel.hidden = false;
    searchToggle.setAttribute("aria-expanded", "true");
    searchToggle.setAttribute("aria-label", "Close search");
    searchInput.focus();
  }
  function closeSearch() {
    searchPanel.hidden = true;
    searchToggle.setAttribute("aria-expanded", "false");
    searchToggle.setAttribute("aria-label", "Search plans");
    if (searchInput.value) {           // closing clears the filter so no hidden search stays active
      searchInput.value = "";
      state.query = "";
      state.limit = PAGE_SIZE;
      render();
    }
    searchToggle.focus();
  }
  searchToggle.addEventListener("click", () => (searchPanel.hidden ? openSearch() : closeSearch()));

  let scrolledForQuery = false;
  searchInput.addEventListener("input", debounce((e) => {
    state.query = e.target.value;
    state.limit = PAGE_SIZE;
    render();
    // bring the results into view once per search, so typing shows matches straight away
    if (state.query && !scrolledForQuery && offers.getBoundingClientRect().top > window.innerHeight * 0.5) {
      showResults(); scrolledForQuery = true;
    }
    if (!state.query) scrolledForQuery = false;
  }, 150));
  $("#search-form").addEventListener("submit", (e) => { e.preventDefault(); showResults(); });

  // "/" opens search, Escape closes it
  document.addEventListener("keydown", (e) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (e.key === "/" && !typing) { e.preventDefault(); openSearch(); }
    if (e.key === "Escape" && !searchPanel.hidden) closeSearch();
  });

  render();

  /* =========================================================
     3. HOW IT WORKS — join / host switch
     ========================================================= */
  function setPanel(name) {
    $$(".switch button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.panel === name)));
    $("#panel-join").hidden = name !== "join";
    $("#panel-host").hidden = name !== "host";
  }
  $$(".switch button").forEach((b) => b.addEventListener("click", () => setPanel(b.dataset.panel)));
  // "How hosting works" link in the hosts section opens the host steps
  $$("[data-goto-path]").forEach((a) => a.addEventListener("click", () => setPanel(a.dataset.gotoPath)));

  /* =========================================================
     4. HOST PAYBACK CALCULATOR
     Even split across shared seats + host's own seat,
     minus the 10% service fee on what members pay.
     ========================================================= */
  const FEE = 0.10;
  const calcPrice = $("#calc-price");
  const calcSeats = $("#calc-seats");

  function updateCalc() {
    const price = Math.max(0, Number(calcPrice.value) || 0);
    const seats = Number(calcSeats.value);
    const each = price / (seats + 1);
    const earn = each * seats * (1 - FEE);
    $("#calc-seats-out").textContent = seats;
    $("#calc-each").textContent = naira(each);
    $("#calc-earn").textContent = `${naira(earn)}/mo`;
    $("#calc-dots").innerHTML = `<span class="seat is-taken" title="You"></span>` +
      Array.from({ length: seats }, () => `<span class="seat"></span>`).join("");
  }
  calcPrice.addEventListener("input", updateCalc);
  calcSeats.addEventListener("input", updateCalc);
  updateCalc();

  /* =========================================================
     5. SMALL THINGS
     ========================================================= */
  const nav = $("#nav");
  window.addEventListener("scroll", () => nav.classList.toggle("is-scrolled", window.scrollY > 8), { passive: true });
  $("#year").textContent = new Date().getFullYear();
}

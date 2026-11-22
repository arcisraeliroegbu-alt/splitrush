(() => {
  const S = window.SERVICES;
  const set = document.getElementById("set");
  const mq = document.querySelector(".subs__marquee");
  const tg = document.getElementById("tg");
  if (!S || !set || !mq || !tg) return;

  set.innerHTML = S.map(([n,c,p,t,o,a,b]) => {
    const k = b - a;
    return `<li class="subs-card" style="--tile:${t};${o ? `--on:${o}` : ""}"><div class="subs-card__head"><span class="subs-card__logo" aria-hidden="true">${n[0]}</span><div><h3 class="subs-card__name">${n}</h3><p class="subs-card__type">${c}</p></div></div><div class="subs-card__price">${p}<span>/month</span></div><div class="subs-card__foot"><div class="subs-seats"><span class="subs-seats__bar" style="--taken:${a};--total:${b}" aria-hidden="true"></span><span class="subs-seats__label">${k} seat${k > 1 ? "s" : ""} open</span></div><button type="button" class="subs-card__join" data-n="${n}">Join<span class="sr"> ${n}</span></button></div></li>`;
  }).join("");

  // Duplicate the list so the scroll loops seamlessly
  const clone = set.cloneNode(true);
  clone.removeAttribute("id");
  clone.classList.add("subs__set--clone");
  clone.setAttribute("aria-hidden", "true");
  clone.inert = true;
  set.parentNode.appendChild(clone);

  // Pause / resume
  tg.onclick = () => {
    const paused = mq.classList.toggle("is-paused");
    tg.textContent = paused ? "Resume scrolling" : "Pause scrolling";
  };

  // Tell the rest of the page which service was picked (search.js listens)
  set.onclick = (e) => {
    const b = e.target.closest("[data-n]");
    if (b) document.dispatchEvent(new CustomEvent("service:select", { detail: b.dataset.n }));
  };
})();
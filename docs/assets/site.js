// Mnemosyne site: tabs, copy buttons and scroll reveals. Everything here is
// an enhancement: with no JS every tab panel and card is visible.
(function () {
  // --- tabs (WAI-ARIA tabs pattern: arrows, Home, End) ---
  document.querySelectorAll('[role="tablist"]').forEach((list) => {
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    function select(tab, focus) {
      tabs.forEach((t) => {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(t.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
      });
      if (focus) tab.focus();
    }
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => select(tab, false));
      tab.addEventListener("keydown", (e) => {
        const n = tabs.length;
        const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        select(tabs[next], true);
      });
    });
    const current = tabs.find((t) => t.getAttribute("aria-selected") === "true") || tabs[0];
    if (current) select(current, false);
  });

  // --- copy buttons ---
  document.querySelectorAll("[data-copy]").forEach((btn) => {
    if (!navigator.clipboard) {
      btn.hidden = true;
      return;
    }
    let reset = 0;
    btn.setAttribute("aria-live", "polite");
    btn.addEventListener("click", async () => {
      const src = document.querySelector(btn.dataset.copy);
      if (!src) return;
      try {
        await navigator.clipboard.writeText(src.textContent.trim());
        btn.textContent = "Copied";
        btn.classList.add("copied");
        clearTimeout(reset); // repeated clicks restart the timer instead of racing it
        reset = setTimeout(() => {
          btn.textContent = "Copy";
          btn.classList.remove("copied");
        }, 1600);
      } catch {
        btn.textContent = "Select to copy";
      }
    });
  });

  // --- reveal on scroll (skipped under reduced motion) ---
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // --- hero art: pause the decoration while it is off-screen ---
  const art = document.querySelector(".hero-art");
  if (art && !reduce && "IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      entries.forEach((entry) => art.classList.toggle("paused", !entry.isIntersecting));
    }).observe(art);
  }
  if (!reduce && "IntersectionObserver" in window) {
    document.documentElement.classList.add("reveal-ready");
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add("is-in");
          io.unobserve(entry.target);
        });
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    document.querySelectorAll(".reveal").forEach((el, i) => {
      el.style.transitionDelay = `${(i % 3) * 60}ms`;
      io.observe(el);
    });
  }
})();

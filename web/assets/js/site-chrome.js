(() => {
  const header = document.querySelector(".df-header");
  if (header) {
    const sync = () => header.classList.toggle("is-scrolled", window.scrollY > 12);
    window.addEventListener("scroll", sync, { passive: true });
    sync();
  }

  const btn = document.querySelector(".df-menu-btn");
  const nav = document.getElementById("df-mobile-nav");
  if (btn && nav) {
    const close = () => {
      nav.classList.remove("is-open");
      nav.classList.add("hidden");
      btn.setAttribute("aria-expanded", "false");
    };
    const open = () => {
      nav.classList.add("is-open");
      nav.classList.remove("hidden");
      btn.setAttribute("aria-expanded", "true");
    };

    btn.addEventListener("click", () => {
      if (nav.classList.contains("is-open")) close();
      else open();
    });
    nav.querySelectorAll("a").forEach((a) => a.addEventListener("click", close));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });
  }
})();

/* New Year sale bar. Shows only inside the sale window (midnight PT Jan 6 → midnight PT
   Jan 13 2027, matching NEW_YEAR_SALE in api/_lib/pro-plan.js); dismissible. Billing
   enforces the real window. */
(() => {
  const START = Date.parse("2027-01-06T08:00:00Z");
  const END = Date.parse("2027-01-13T08:00:00Z");
  const now = Date.now();
  if (!(now >= START && now < END)) return;
  if (/^\/(onboard|dashboard)/.test(location.pathname) && document.body.classList.contains("dash-authed")) return;
  try {
    if (sessionStorage.getItem("sc-ny50-bar") === "x") return;
  } catch (_) {}
  const hoursLeft = Math.max(1, Math.ceil((END - now) / 3600000));
  const when = hoursLeft <= 48 ? `${hoursLeft}h left` : "ends Tue Jan 12";
  const bar = document.createElement("div");
  bar.className = "sc-sale-bar";
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "New Year sale");
  bar.innerHTML =
    '<a class="sc-sale-bar-link" href="/dashboard?signup=1&utm_source=site&utm_medium=bar&utm_campaign=ny50">' +
    "<strong>New Year sale.</strong> " +
    '<span>50% off SuperCompress Pro for 3 months: $5/mo for 100M tokens</span> ' +
    `<em>${when} →</em></a>` +
    '<button type="button" class="sc-sale-bar-x" aria-label="Dismiss">×</button>';
  const style = document.createElement("style");
  style.textContent =
    ".sc-sale-bar{position:fixed;left:0;right:0;bottom:0;z-index:60;box-shadow:0 -6px 24px rgba(5,102,255,.25);display:flex;align-items:center;justify-content:center;gap:8px;" +
    "padding:9px 44px;background:#0566ff;color:#fff;font:500 13px/1.35 Geist,system-ui,sans-serif;text-align:center}" +
    ".sc-sale-bar-link{color:#fff;text-decoration:none}.sc-sale-bar-link:hover span{text-decoration:underline}" +
    ".sc-sale-bar-link em{font-style:normal;font-weight:600;opacity:.9;white-space:nowrap}" +
    ".sc-sale-bar-x{position:absolute;right:10px;top:50%;transform:translateY(-50%);background:none;border:0;" +
    "color:#fff;font-size:18px;line-height:1;cursor:pointer;opacity:.8;padding:4px 6px}" +
    "@media(max-width:640px){.sc-sale-bar span{display:none}}";
  document.head.appendChild(style);
  document.body.appendChild(bar);
  bar.querySelector(".sc-sale-bar-x").addEventListener("click", () => {
    bar.remove();
    try {
      sessionStorage.setItem("sc-ny50-bar", "x");
    } catch (_) {}
  });
})();

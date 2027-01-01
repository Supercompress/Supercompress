/** /ambassadors/dashboard: link, customers, earnings, payouts and things to share. */
import { PLACES, WORDS, IDEAS, bayer, drawImage, download } from "./ambassador-kit.js?v=1";

const FIREBASE = "https://www.gstatic.com/firebasejs/11.0.2";
const SITE = "https://www.supercompress.dev";
const EXAMPLE = new URLSearchParams(location.search).has("example");
const TABS = ["overview", "customers", "payouts", "share"];
const $ = (id) => document.getElementById(id);
const all = (sel) => [...document.querySelectorAll(sel)];
const usd = (cents) => (Number(cents || 0) / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const count = (n) => Number(n || 0).toLocaleString("en-US");
const tokens = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(Math.round(n)));
const plural = (n, one, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
const day = (sec) => new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};

let currentUser = null;
let me = null;

async function copyText(button, text) {
  const label = (button.dataset.label ||= button.textContent);
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Select and copy";
  }
  setTimeout(() => { button.textContent = label; }, 1500);
}

/* Charts */

/** One series of bars, drawn as the brand's ordered dither. Values also go in a hidden table. */
function bars(host, title, rows, format, axis) {
  const top = Math.max(1, ...rows.map((r) => r.n));
  const plot = el("div", { className: "bars" });
  const tip = el("div", { className: "tip", hidden: true });
  tip.setAttribute("aria-hidden", "true");
  const show = (button, row) => {
    tip.textContent = `${row.label}: ${format(row.n)}`;
    tip.hidden = false;
    const half = tip.offsetWidth / 2, x = button.offsetLeft + button.offsetWidth / 2;
    tip.style.left = `${Math.min(Math.max(x, half), host.clientWidth - half)}px`;
    tip.style.top = `${button.offsetTop + button.offsetHeight * (1 - row.n / top) - 8}px`;
  };
  for (const row of rows) {
    const button = el("button", { type: "button", tabIndex: row.n ? 0 : -1 });
    button.setAttribute("aria-label", `${row.label}: ${format(row.n)}`);
    button.addEventListener("pointerenter", () => show(button, row));
    button.addEventListener("focus", () => show(button, row));
    button.addEventListener("pointerleave", () => { tip.hidden = true; });
    button.addEventListener("blur", () => { tip.hidden = true; });
    if (row.n) button.append(el("canvas"));
    plot.append(button);
  }
  plot.setAttribute("role", "group");
  plot.setAttribute("aria-label", title);
  const labels = el("div", { className: `axis ${axis}` });
  labels.setAttribute("aria-hidden", "true");
  const shown = axis === "ends" ? [rows[0], rows.at(-1)] : rows;
  labels.append(...shown.map((r) => el("span", { textContent: r.short })));
  host.append(plot, labels, tip);
  host.style.position = "relative";

  const paint = () => {
    const dpr = window.devicePixelRatio || 1;
    [...plot.children].forEach((button, n) => {
      const c = button.firstChild;
      if (!c || !c.clientWidth) return;
      const w = c.clientWidth, h = Math.max(4, Math.round(plot.clientHeight * (rows[n].n / top))), cell = 3;
      c.width = w * dpr; c.height = h * dpr; c.style.height = `${h}px`;
      const x = c.getContext("2d");
      x.scale(dpr, dpr);
      x.fillStyle = "#0566ff";
      x.fillRect(0, 0, w, 3); // a solid cap keeps the value readable
      for (let j = 0; j < h / cell; j++) for (let i = 0; i < w / cell; i++) {
        if (1 - 0.45 * ((j * cell) / plot.clientHeight) > bayer(i, j)) x.fillRect(i * cell, j * cell, cell, cell);
      }
    });
  };
  new ResizeObserver(paint).observe(plot);
}

function monthly(payments) {
  const sums = new Map();
  for (const p of payments) {
    const key = new Date(p.paid_at * 1000).toISOString().slice(0, 7);
    sums.set(key, (sums.get(key) || 0) + p.cents);
  }
  const now = new Date();
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + i, 1));
    const name = (month) => d.toLocaleDateString("en-US", { month, year: month === "long" ? "numeric" : undefined, timeZone: "UTC" });
    return { n: sums.get(d.toISOString().slice(0, 7)) || 0, label: name("long"), short: name("short") };
  });
}

function daily(host, title, unit, data) {
  host.replaceChildren();
  if (!data) return host.append(el("p", { className: "muted", textContent: `We couldn't load ${unit}s. Refresh in a minute.` }));
  const total = data.days.reduce((t, d) => t + d.n, 0);
  const rows = data.days.map((d) => {
    const label = new Date(`${d.day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    return { n: d.n, label, short: label };
  });
  host.append(el("h3", { textContent: title }), el("p", { className: "num", textContent: count(total) }));
  bars(host, `${title}, by day`, rows, (n) => plural(n, unit), "ends");
}

/* Sections */

function rowsOf(table, head, rows) {
  const t = el("table");
  t.append(el("caption", { className: "sr", textContent: table }));
  const tr = t.createTHead().insertRow();
  head.forEach((h, i) => tr.append(el("th", { scope: "col", textContent: h, className: i === head.length - 1 ? "r" : "" })));
  const body = t.createTBody();
  for (const cells of rows) {
    const row = body.insertRow();
    cells.forEach((c, i) => {
      const cell = row.insertCell();
      if (i === cells.length - 1) cell.className = "r";
      cell.append(c);
    });
  }
  return t;
}

const empty = (text) => el("p", { className: "muted empty", textContent: text });

function renderMoney({ stats }) {
  for (const dl of all("[data-money]")) {
    if (!stats) {
      dl.replaceChildren(el("div", { style: "grid-column:1/-1" }, el("dd", { className: "error", textContent: "We couldn't load your earnings. Refresh in a minute." })));
      continue;
    }
    const held = [...stats.payments].filter((p) => p.ready_at * 1000 > Date.now()).sort((a, b) => a.ready_at - b.ready_at)[0];
    const cell = (label, value, hint, big) => el("div", {}, el("dt", { textContent: label }), el("dd", { className: `num${big ? " big" : ""}`, textContent: value }), ...(hint ? [el("dd", { className: "hint", textContent: hint })] : []));
    dl.replaceChildren(
      cell("Ready to pay out", usd(stats.payable_cents), stats.balance_cents < 0
        ? `A refund after your last payout left ${usd(-stats.balance_cents)} to make up first.`
        : stats.payable_cents ? "Goes out with the next monthly payout" : "", true),
      cell("In the 30-day hold", usd(stats.pending_cents), held ? `Next clears ${day(held.ready_at).replace(/, \d{4}$/, "")}` : ""),
      cell("Paid out", usd(stats.paid_out_cents)),
      cell("Earned so far", usd(stats.earned_cents)),
    );
  }
}

function renderOverview({ stats, visitors, signups, credits, ambassador }) {
  const host = $("earn-chart");
  host.replaceChildren();
  const months = monthly(stats?.payments || []);
  $("earn-sub").textContent = "By the month your customers paid, after refunds.";
  if (stats?.payments.length) bars(host, "Earnings by month", months, usd, "months");
  else host.append(empty(stats ? "Nothing yet. When someone you sent pays for Pro, it shows here and we email you." : "We couldn't load this. Refresh in a minute."));

  daily($("visitors-chart"), "New visitors", "visitor", visitors);
  daily($("signups-chart"), "Signups", "signup", signups);

  const left = Math.max(0, credits.allowance - credits.used);
  $("cred-left").textContent = `${tokens(left)} left`;
  $("cred-bar").style.width = `${Math.min(100, (credits.used / (credits.allowance || 1)) * 100)}%`;
  $("cred-text").textContent = `${tokens(credits.used)} of ${tokens(credits.allowance)} tokens used this month.${ambassador.credits_m ? ` ${count(ambassador.credits_m)}M of that is from us, and it renews each month.` : ""}`;

  const item = (name, value) => el("li", {}, el("span", { textContent: name }), el("span", { textContent: value }));
  const known = (visitors?.sources || []).map((s) => item(PLACES.find(([id]) => id === s.name)?.[1] || s.name, count(s.n)));
  const tagged = (visitors?.sources || []).reduce((t, s) => t + s.n, 0);
  if (known.length && visitors.total > tagged) known.push(item("Your plain link", count(visitors.total - tagged)));
  $("sources").replaceChildren(...(known.length ? known : [empty("Make a link for each place you post, and they show up here.")]));
  $("totals").replaceChildren(
    item("New visitors", visitors ? count(visitors.total) : "–"),
    item("Signups", signups ? count(signups.total) : "–"),
    item("On free trial", stats ? count(stats.trialing) : "–"),
    item("Paying now", stats ? count(stats.paying) : "–"),
    item("Ever paid", stats ? count(stats.customers_paid) : "–"),
  );

  const steps = [
    ["Check your PayPal email", Boolean(ambassador.payout_email), "#payouts"],
    ["Share your link somewhere", visitors?.total > 0, "#share"],
    ["Get your first signup", signups?.total > 0, "#share"],
    ["Get your first paying customer", stats?.customers_paid > 0, "#customers"],
  ];
  $("start-card").hidden = steps.every(([, done]) => done) || !stats || !signups || !visitors;
  $("steps").replaceChildren(...steps.map(([text, done, href]) => el("li", { className: done ? "done" : "" }, done ? text : el("a", { href, textContent: text }))));
}

const STATUS = { paying: "Paying", trial: "On free trial", late: "Card failed", ended: "Cancelled" };

function renderCustomers({ stats, signups }) {
  const list = stats?.customers || [];
  const meter = (n) => {
    const m = el("span", { className: "twelve" }, ...Array.from({ length: 12 }, (_, i) => el("i", { className: i < n ? "on" : "" })));
    m.setAttribute("aria-hidden", "true");
    return el("span", {}, m, `${n} of 12`);
  };
  $("customer-card").replaceChildren(list.length
    ? rowsOf("Customers", ["Customer", "Started", "Status", "Payments", "You've earned"], list.map((c, i) => [
      `Customer ${list.length - i}`, c.since ? day(c.since) : "–",
      el("span", { className: `status ${c.status}`, textContent: STATUS[c.status] }), meter(c.payments), usd(c.cents)]))
    : empty(stats ? "No customers yet. People show up here when they start a Pro trial or pay." : "We couldn't load this. Refresh in a minute."));
  const waiting = signups && stats ? Math.max(0, signups.total - list.length) : 0;
  $("not-yet").textContent = waiting ? `${waiting === 1 ? "1 more person has" : `${count(waiting)} more people have`} signed up through your link and haven't started Pro.` : "";
}

let showAll = false;
function renderPayouts({ stats, ambassador }) {
  const sent = ambassador.payouts || [];
  $("sent").replaceChildren(sent.length
    ? rowsOf("Payouts sent", ["Sent", "Amount"], sent.map((p) => [day(p.at), usd(p.cents)]))
    : empty("None yet."));
  const pays = stats?.payments || [], shown = showAll ? pays : pays.slice(0, 10);
  $("csv").hidden = !pays.length;
  $("pays").replaceChildren(pays.length
    ? rowsOf("Payments", ["Customer paid", "Refund window ends", "You earn"], shown.map((p) => [day(p.paid_at), day(p.ready_at), usd(p.cents)]))
    : empty("Nothing yet."));
  if (pays.length > shown.length) {
    const more = el("button", { className: "btn alt", type: "button", textContent: `Show all ${count(pays.length)}` });
    more.style.marginTop = "14px";
    more.addEventListener("click", () => { showAll = true; renderPayouts(me); });
    $("pays").append(more);
  }
  if (document.activeElement !== $("p-email")) $("p-email").value = ambassador.payout_email;
}

/* Share */

const short = (url) => url.replace(`${SITE}`, "supercompress.dev");
function linkFor(source, page = "start") {
  const { code } = me.ambassador;
  if (page === "home") return `${SITE}/?ref=${code}${source ? `&s=${source}` : ""}`;
  return `${SITE}/c/${code}${source ? `?s=${source}` : ""}`;
}

async function renderLink() {
  const url = linkFor($("l-where").value, $("l-page").value);
  $("l-out").textContent = short(url);
  $("l-copy").dataset.url = url;
  const { default: qrcode } = await import("./vendor/qrcode.mjs");
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const c = $("qr"), x = c.getContext("2d"), n = qr.getModuleCount(), cell = Math.floor(c.width / (n + 8)), pad = (c.width - cell * n) / 2;
  x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
  x.fillStyle = "#0f1729";
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) x.fillRect(pad + k * cell, pad + r * cell, cell, cell);
}

let word = WORDS[0][0];
function renderWords() {
  const [, , source, write] = WORDS.find(([id]) => id === word);
  $("words").textContent = write(short(linkFor(source)));
  for (const b of $("word-tabs").children) b.setAttribute("aria-pressed", String(b.dataset.id === word));
}

function renderShare() {
  renderLink().catch(() => {});
  renderWords();
  for (const c of all("[data-image]")) drawImage(c, short(linkFor("")));
}

/* Page */

function showTab() {
  const tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : TABS[0];
  for (const id of TABS) $(id).hidden = id !== tab;
  for (const a of all(".tabs a")) a.hash === `#${tab}` ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  document.title = `${$(tab).querySelector("h1").textContent} | Ambassador dashboard`;
  window.scrollTo(0, 0);
}

function gate({ title, text = "", error = "", google = false, link = "" }) {
  $("app").hidden = true;
  $("gate").hidden = false;
  $("gate-title").textContent = title;
  $("gate-text").textContent = text;
  $("gate-error").textContent = error;
  $("google").hidden = $("gate-email").hidden = !google;
  $("gate-link").hidden = !link;
  $("gate-link").textContent = link;
}

function render(data) {
  const { ambassador } = data;
  if (!ambassador) return gate({ title: "You haven't applied yet", text: `Signed in as ${currentUser.email || "your account"}. Applying takes about a minute.`, link: "Apply to join" });
  if (ambassador.status === "pending") return gate({ title: "We have your application", text: `We'll email you when it's reviewed. Your link will be ${short(ambassador.link)}.` });
  me = data;
  $("gate").hidden = true;
  $("app").hidden = false;
  $("paused-note").hidden = ambassador.status !== "paused";
  for (const n of all("[data-link]")) n.textContent = short(ambassador.link);
  renderMoney(data);
  renderOverview(data);
  renderCustomers(data);
  renderPayouts(data);
  renderShare();
  showTab();
}

async function api(body) {
  const token = await currentUser.getIdToken();
  const res = await fetch("/api/ambassadors", {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || "Something went wrong. Try again.");
  return data;
}

async function load() {
  const user = currentUser;
  try {
    const data = await api();
    if (user === currentUser) render(data);
  } catch (err) {
    if (user === currentUser) gate({ title: "We couldn't open your dashboard", error: err.message });
  }
}

$("l-where").append(...PLACES.map(([value, name]) => new Option(name, value)));
$("l-where").addEventListener("change", () => renderLink());
$("l-page").addEventListener("change", () => renderLink());
$("l-copy").addEventListener("click", () => copyText($("l-copy"), $("l-copy").dataset.url));
$("qr-save").addEventListener("click", () => $("qr").toBlob((b) => download(`supercompress-qr-${$("l-where").value || "link"}.png`, b)));
$("word-tabs").append(...WORDS.map(([id, name]) => {
  const b = el("button", { type: "button", textContent: name });
  b.dataset.id = id;
  b.addEventListener("click", () => { word = id; renderWords(); });
  return b;
}));
$("words-copy").addEventListener("click", () => copyText($("words-copy"), $("words").textContent));
$("ideas").append(...IDEAS.map((text) => el("li", { textContent: text })));
for (const c of all("[data-image]")) c.nextElementSibling.addEventListener("click", () => c.toBlob((b) => download(`supercompress-${c.dataset.image}.png`, b)));
for (const b of all("[data-copy-link]")) b.addEventListener("click", () => copyText(b, me.ambassador.link));
$("csv").addEventListener("click", () => {
  const iso = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
  const lines = ["customer_paid,refund_window_ends,you_earn_usd", ...me.stats.payments.map((p) => [iso(p.paid_at), iso(p.ready_at), (p.cents / 100).toFixed(2)].join(","))];
  download("supercompress-earnings.csv", new Blob([lines.join("\n")], { type: "text/csv" }));
});
$("payout-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector("button");
  $("p-error").textContent = EXAMPLE ? "This is an example, so it can't be saved." : "";
  if (EXAMPLE) return;
  button.disabled = true;
  try {
    me.ambassador = (await api({ action: "payout_email", payout_email: $("p-email").value })).ambassador;
    button.textContent = "Saved";
    setTimeout(() => { button.textContent = "Save"; }, 1500);
  } catch (err) {
    $("p-error").textContent = err.message;
  } finally {
    button.disabled = false;
  }
});
window.addEventListener("hashchange", () => { if (me) showTab(); });

async function start() {
  if (EXAMPLE) {
    const { example } = await import("./ambassador-example.js?v=1");
    $("example-note").hidden = false;
    $("signout").hidden = true;
    return render(example());
  }
  const [{ initializeApp }, fb, res] = await Promise.all([
    import(`${FIREBASE}/firebase-app.js`),
    import(`${FIREBASE}/firebase-auth.js`),
    fetch("/api/firebase-config", { cache: "no-store" }),
  ]);
  if (!res.ok) throw new Error("config");
  const auth = fb.getAuth(initializeApp(await res.json()));
  $("google").addEventListener("click", async () => {
    $("gate-error").textContent = "";
    const provider = new fb.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    try {
      await fb.signInWithPopup(auth, provider);
    } catch (err) {
      if (err.code === "auth/popup-blocked") return fb.signInWithRedirect(auth, provider);
      if (!/popup-closed|cancelled-popup/.test(err.code || "")) $("gate-error").textContent = "Google sign-in didn't work. Try again.";
    }
  });
  $("signout").addEventListener("click", () => fb.signOut(auth));
  fb.onAuthStateChanged(auth, (user) => {
    currentUser = user;
    me = null;
    showAll = false;
    if (!user) return gate({ title: "Ambassador dashboard", text: "Sign in with the account you applied with.", google: true });
    gate({ title: "Loading…" });
    load();
  });
}

start().catch(() => gate({ title: "The dashboard didn't load", error: "Refresh the page to try again." }));

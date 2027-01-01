/** /ambassadors: sign in, apply, and see your link and earnings. */
const FIREBASE = "https://www.gstatic.com/firebasejs/11.0.2";
const $ = (id) => document.getElementById(id);
const VIEWS = ["loading", "signed-out", "apply", "pending", "account"];
const usd = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;

let currentUser = null;

/** Starter copy. Each one says the sharer is paid, next to the link. */
const KIT = [
  (link) => `My coding agent kept filling up on test logs and diffs. SuperCompress cuts them down to the lines that answer my question, and keeps those lines word for word.\n\nSign up here and you get 5M free tokens a month for 30 days instead of 1M: ${link}\n(I earn a commission if you sign up through this.)`,
  (link) => `Free thing worth installing if you use Claude Code: SuperCompress shows your 5-hour and weekly limits in the status line. No account needed for that part.\n\n${link}\n(I'm a SuperCompress ambassador and earn a commission on paid plans.)`,
  (link) => `To say in a video, before you show it: "I'm a SuperCompress ambassador, so I earn a commission if you pay for it through my link. You get 5M free tokens a month for 30 days. That's ${link}."`,
];

async function copyText(button, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Select and copy";
  }
  setTimeout(() => { button.textContent = label; }, 1500);
}

function renderKit(link) {
  $("kit").replaceChildren(...KIT.map((write) => {
    const box = document.createElement("div");
    const text = document.createElement("p");
    const button = document.createElement("button");
    box.className = "kit";
    button.className = "btn alt small";
    button.type = "button";
    text.textContent = write(link);
    button.textContent = "Copy";
    button.addEventListener("click", () => copyText(button, text.textContent, "Copy"));
    box.append(text, button);
    return box;
  }));
}

const day = (sec) => new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

function renderPayments(payments) {
  $("pays").hidden = !payments?.length;
  $("pay-none").hidden = !payments || payments.length > 0;
  $("pays").tBodies[0].replaceChildren(...(payments || []).map((p) => {
    const row = document.createElement("tr");
    for (const text of [day(p.paid_at), usd(p.cents), day(p.ready_at)]) {
      row.insertCell().textContent = text;
    }
    return row;
  }));
}

/** Square share image: what the product does, the person's link, and that they're paid. */
async function renderShare(link) {
  const c = $("share"), x = c.getContext("2d"), blue = "#0566ff";
  const logo = new Image();
  logo.src = "/assets/img/logo-chevrons.png";
  await Promise.all([logo.decode().catch(() => {}), document.fonts.load("400 90px Geist"), document.fonts.load("500 90px Geist")]);
  x.fillStyle = "#f7f5f2";
  x.fillRect(0, 0, 1080, 1080);
  // Dithered wash rising from the bottom edge.
  const B = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  x.fillStyle = "#0566ff38";
  for (let j = 0; j < 216; j++) for (let i = 0; i < 216; i++) {
    const v = (j / 216 - 0.62) * 1.5 + 0.12 * Math.sin(i * 0.045) + 0.08 * Math.sin(i * 0.02 + j * 0.05);
    if (v > (B[(j % 4) * 4 + (i % 4)] + 0.5) / 16) x.fillRect(i * 5, j * 5, 4, 4);
  }
  x.fillStyle = "#000";
  x.textBaseline = "alphabetic";
  if (logo.naturalWidth) x.drawImage(logo, 90, 92, 52, 52);
  x.font = "500 38px Geist";
  x.fillText("SuperCompress", 160, 131);
  x.letterSpacing = "-2.5px";
  x.font = "400 104px Geist";
  x.fillText("Your coding agent", 86, 330);
  x.fillText("reads too much.", 86, 446);
  x.letterSpacing = "0px";
  x.fillStyle = "#4b5567";
  x.font = "400 42px Geist";
  x.fillText("Cut long logs and diffs down to the lines", 90, 546);
  x.fillText("that matter. Kept word for word.", 90, 602);
  x.fillStyle = blue;
  x.beginPath();
  x.roundRect(90, 700, 900, 140, 20);
  x.fill();
  x.fillStyle = "#fff";
  let size = 56;
  do { x.font = `500 ${size}px Geist`; size -= 2; } while (x.measureText(link).width > 820);
  x.textAlign = "center";
  x.fillText(link, 540, 770 + size * 0.36);
  x.textAlign = "left";
  x.fillStyle = "#0f1729";
  x.font = "400 34px Geist";
  x.fillText("New accounts get 5M free tokens a month for 30 days.", 90, 906);
  x.fillText("I earn a commission if you sign up through this.", 90, 956);
}

function view(name) {
  for (const id of VIEWS) $(id).hidden = id !== name;
  // Once someone has applied, the sales pitch is noise: lead with their own account.
  const joined = name === "pending" || name === "account";
  $("pitch").hidden = joined;
  $("perks").hidden = joined;
  $("join-copy").hidden = joined;
  $("join-grid").style.gridTemplateColumns = joined ? "minmax(0, 760px)" : "";
  $("signout").hidden = !currentUser;
}

const showError = (message) => { $("error").textContent = message || ""; };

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

function render({ ambassador, stats }) {
  if (!ambassador) {
    $("who").textContent = currentUser.email || "your account";
    if (!$("f-pay").value) $("f-pay").value = currentUser.email || "";
    return view("apply");
  }
  const short = ambassador.link.replace("https://www.", "");
  if (ambassador.status === "pending") {
    $("pending-link").textContent = short;
    return view("pending");
  }
  $("acc-title").textContent = ambassador.status === "paused" ? "Your ambassador account is paused" : "Your link";
  $("acc-link").textContent = short;
  $("copy").dataset.link = ambassador.link;
  renderKit(short);
  renderShare(short);
  renderPayments(stats?.payments);
  $("p-email").value = ambassador.payout_email;
  $("stats").hidden = !stats;
  $("stats-error").textContent = stats ? "" : "We couldn't load your earnings. Refresh in a minute.";
  if (stats) {
    $("s-payable").textContent = usd(stats.payable_cents);
    $("s-pending").textContent = usd(stats.pending_cents);
    $("s-paid").textContent = usd(stats.paid_out_cents);
    $("s-paying").textContent = stats.paying;
    $("s-trialing").textContent = stats.trialing;
    $("s-credits").textContent = `${ambassador.credits_m}M`;
  }
  view("account");
}

async function load() {
  const user = currentUser;
  showError("");
  try {
    const data = await api();
    if (user === currentUser) render(data);
  } catch (err) {
    if (user !== currentUser) return; // signed out or switched account while this was loading
    view(null);
    showError(err.message);
  }
}

async function withButton(form, run) {
  const button = form.querySelector("button");
  button.disabled = true;
  showError("");
  try {
    await run(button);
  } catch (err) {
    showError(err.message);
  } finally {
    button.disabled = false;
  }
}

$("apply").addEventListener("submit", (event) => {
  event.preventDefault();
  withButton(event.target, async () => {
    const user = currentUser;
    const data = await api({ action: "apply", ...Object.fromEntries(new FormData(event.target)) });
    if (user !== currentUser) return;
    render(data);
    $("join").scrollIntoView();
  });
});

$("payout").addEventListener("submit", (event) => {
  event.preventDefault();
  withButton(event.target, async (button) => {
    await api({ action: "payout_email", payout_email: $("p-email").value });
    button.textContent = "Saved";
    setTimeout(() => { button.textContent = "Save"; }, 1500);
  });
});

$("share-save").addEventListener("click", () => $("share").toBlob((blob) => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "supercompress-link.png";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}));

$("copy").addEventListener("click", () => copyText($("copy"), $("copy").dataset.link, "Copy link"));

async function start() {
  const [{ initializeApp }, fb, res] = await Promise.all([
    import(`${FIREBASE}/firebase-app.js`),
    import(`${FIREBASE}/firebase-auth.js`),
    fetch("/api/firebase-config", { cache: "no-store" }),
  ]);
  if (!res.ok) throw new Error("config");
  const auth = fb.getAuth(initializeApp(await res.json()));

  $("google").addEventListener("click", async () => {
    showError("");
    const provider = new fb.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    try {
      await fb.signInWithPopup(auth, provider);
    } catch (err) {
      if (err.code === "auth/popup-blocked") return fb.signInWithRedirect(auth, provider);
      if (!/popup-closed|cancelled-popup/.test(err.code || "")) showError("Google sign-in didn't work. Try again.");
    }
  });
  $("signout").addEventListener("click", () => fb.signOut(auth));
  fb.onAuthStateChanged(auth, (user) => {
    currentUser = user;
    showError("");
    if (!user) return view("signed-out");
    view("loading");
    load();
  });
}

start().catch(() => {
  view(null);
  showError("Sign-in didn't load. Refresh the page to try again.");
});

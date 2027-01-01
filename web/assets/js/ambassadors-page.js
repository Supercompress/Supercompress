/** /ambassadors: sign in, apply, and see your link and earnings. */
const FIREBASE = "https://www.gstatic.com/firebasejs/11.0.2";
const $ = (id) => document.getElementById(id);
const VIEWS = ["loading", "signed-out", "apply", "pending", "account"];
const usd = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;

let currentUser = null;

/** Starter copy. Each one says the sharer is paid, next to the link. */
const KIT = [
  (link) => `My coding agent kept filling up on test logs and diffs. SuperCompress cuts them down to the lines that answer my question, and keeps those lines word for word.\n\n${link}\n(I earn a commission if you sign up through this.)`,
  (link) => `Free thing worth installing if you use Claude Code: SuperCompress shows your 5-hour and weekly limits in the status line. No account needed for that part.\n\n${link}\n(I'm a SuperCompress ambassador and earn a commission on paid plans.)`,
  (link) => `To say in a video, before you show it: "I'm a SuperCompress ambassador, so I earn a commission if you sign up with my link, ${link}."`,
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

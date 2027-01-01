/** /ambassadors: sign in, apply, and then off to /ambassadors/dashboard once approved. */
const FIREBASE = "https://www.gstatic.com/firebasejs/11.0.2";
const $ = (id) => document.getElementById(id);
const VIEWS = ["loading", "signed-out", "apply", "pending"];

let currentUser = null;

function view(name) {
  for (const id of VIEWS) $(id).hidden = id !== name;
  // Once someone has applied, the sales pitch is noise: lead with their own account.
  const joined = name === "pending";
  $("pitch").hidden = joined;
  $("perks").hidden = joined;
  $("join-copy").hidden = joined;
  $("join-grid").style.gridTemplateColumns = joined ? "minmax(0, 760px)" : "";
  $("signout").hidden = !currentUser;
  $("dash").hidden = Boolean(currentUser);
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

function render({ ambassador }) {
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
  location.replace("/ambassadors/dashboard");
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

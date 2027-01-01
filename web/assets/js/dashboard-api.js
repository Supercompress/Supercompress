/**
 * SuperCompress API Dashboard — Firebase auth + key management
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signOut,
  setPersistence,
  browserLocalPersistence,
  getAdditionalUserInfo,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { claimCreatorRef, createOnboardingController } from "./dashboard-onboarding.js?v=7";

const API_BASE = window.SC_API_BASE || "";
const SESSION_KEY = "sc_dash_session";
const SECRET_KEY = "sc_last_api_secret";
/** In-memory only — never persist sc_live_ keys in sessionStorage (XSS blast radius). */
let memorySecret = "";
try {
  sessionStorage.removeItem(SECRET_KEY);
} catch {
  /* ignore */
}

const onboarding = createOnboardingController({
  apiFetch: (...args) => apiFetch(...args),
});

function cleanConfigValue(value) {
  // Strip whitespace and literal "\n" / "\r" leftovers from poorly pasted Vercel env values.
  return String(value || "")
    .replace(/\\[nr]/gi, "")
    .replace(/[\r\n\t]/g, "")
    .trim()
    .split(/\s+/)[0] || "";
}

function normalizeFirebaseConfig(source = {}) {
  return {
    apiKey: cleanConfigValue(source.apiKey),
    authDomain: cleanConfigValue(source.authDomain),
    projectId: cleanConfigValue(source.projectId),
    storageBucket: cleanConfigValue(source.storageBucket),
    messagingSenderId: cleanConfigValue(source.messagingSenderId),
    appId: cleanConfigValue(source.appId),
  };
}

let cfg = normalizeFirebaseConfig(window.SC_FIREBASE_CONFIG || {});

const $ = (id) => document.getElementById(id);
const viewAuth = $("view-auth");
const viewDash = $("view-dashboard");
const authError = $("auth-error");
const keysGrid = $("keys-grid");
const usageTbody = $("usage-tbody");

let idToken = null;
let currentUser = null;
let keysData = [];
let usageData = {};
let accountUsage = null;
let codingAgentUsage = {};
let agentPluginLink = { linked: false };
let renameKeyId = null;
let auth = null;
let apiMode = "remote";
let authResolved = false;
let snippetTab = "python";
let modalSnippetTab = "python";
let lastCreatedSecret = null;
let defaultKeyProvisioning = false;
let lastBillingSub = null;

function keysCacheUid() {
  if (currentUser?.uid) return String(currentUser.uid);
  if (typeof idToken === "string" && idToken.startsWith("dev:")) {
    const part = idToken.split(":")[1];
    if (part) return `dev:${part}`;
  }
  if (currentUser?.email) return `email:${currentUser.email}`;
  return null;
}

function rememberKeysPayload(data) {
  window.SCDashboardKeysCache?.remember?.(data);
}

function clearKeysCache() {
  window.SCDashboardKeysCache?.clear?.();
}

window.SCDashboardKeysCache = {
  _payload: null,
  _uid: null,
  remember(data) {
    const uid = keysCacheUid();
    if (!uid || !data || typeof data !== "object") return;
    this._uid = uid;
    this._payload = data;
  },
  peek() {
    const uid = keysCacheUid();
    if (!uid || this._uid !== uid) return null;
    return this._payload;
  },
  uid() {
    return keysCacheUid();
  },
  clear() {
    this._payload = null;
    this._uid = null;
    window.SCDashboardAnalytics?.reset?.();
  },
};

const AUTH_NETWORK_MESSAGE =
  "Signed in, but Firebase could not issue a session token. Check your network/ad blocker/VPN and refresh, then try again.";

function apiBaseUrl() {
  if (API_BASE) return API_BASE.replace(/\/$/, "");
  if (typeof window !== "undefined" && window.location?.origin) return window.location.origin;
  return "https://supercompress.dev";
}

function integrationSnippets(apiKey) {
  const key = apiKey || "sc_live_YOUR_KEY";
  const base = apiBaseUrl();
  return {
    python: `# 1. pip install git+https://github.com/Supercompress/Supercompress.git
# 2. export SUPERCOMPRESS_API_KEY="${key}"

from supercompress import SuperCompress

sc = SuperCompress()  # reads SUPERCOMPRESS_API_KEY
out = sc.compress(your_context, "Your question here")
print(out.compressed_text)  # → send to your LLM`,
    node: `const res = await fetch("${base}/api/v1/compress", {
  method: "POST",
  headers: {
    "X-API-Key": process.env.SUPERCOMPRESS_API_KEY ?? "${key}",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    context: yourContext,
    query: "Your question here",
  }),
});
const { compressed_text } = await res.json();`,
    curl: `export SUPERCOMPRESS_API_KEY="${key}"

curl -X POST ${base}/api/v1/compress \\
  -H "X-API-Key: $SUPERCOMPRESS_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"context":"…","query":"…"}'`,
  };
}

function renderSnippet(scope = "dash") {
  const key =
    scope === "modal" && lastCreatedSecret
      ? lastCreatedSecret
      : keysData[0]?.prefix
        ? `${keysData[0].prefix}…`
        : "sc_live_YOUR_KEY";
  const tab = scope === "modal" ? modalSnippetTab : snippetTab;
  const snippets = integrationSnippets(scope === "modal" ? lastCreatedSecret || key : key);
  const text = snippets[tab] || snippets.python;
  const el = scope === "modal" ? $("modal-snippet-code") : $("dash-snippet-code");
  if (el) el.textContent = text;
}

function initSnippetTabs() {
  document.querySelectorAll(".dash-snippet-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const scope = btn.dataset.snippetScope || "dash";
      const tab = btn.dataset.snippet;
      if (scope === "modal") modalSnippetTab = tab;
      else snippetTab = tab;

      const group = btn.closest(".dash-snippet-tabs");
      group?.querySelectorAll(".dash-snippet-tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderSnippet(scope);
    });
  });

  $("btn-copy-snippet")?.addEventListener("click", async () => {
    const text = $("dash-snippet-code")?.textContent || "";
    await navigator.clipboard.writeText(text);
    $("btn-copy-snippet").textContent = "Copied!";
    setTimeout(() => ($("btn-copy-snippet").textContent = "Copy code"), 2000);
  });

  $("btn-copy-modal-snippet")?.addEventListener("click", async () => {
    const text = $("modal-snippet-code")?.textContent || "";
    await navigator.clipboard.writeText(text);
    $("btn-copy-modal-snippet").textContent = "Copied!";
    setTimeout(() => ($("btn-copy-modal-snippet").textContent = "Copy code"), 2000);
  });

  renderSnippet("dash");
}

function saveSession(session) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch (_) {
    /* private browsing */
  }
}

function loadSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch (_) {
    /* ignore */
  }
}

async function ensureFreshToken(force = false) {
  if (auth?.currentUser) {
    try {
      idToken = await auth.currentUser.getIdToken(force);
    } catch (err) {
      idToken = null;
      if (isAuthNetworkError(err)) {
        throw new Error(AUTH_NETWORK_MESSAGE);
      }
      // Firebase signs this browser out when the session was revoked; say why.
      setError(friendlyAuthError(err));
      throw err;
    }
  }
}

function isAuthNetworkError(err) {
  const code = String(err?.code || "");
  const message = String(err?.message || "");
  return code === "auth/network-request-failed" || /network-request-failed|ERR_CONNECTION_RESET/i.test(message);
}

/** Human copy for Firebase Auth errors — never dump raw `Firebase: Error (auth/…)`. */
function authErrorCode(err) {
  const direct = String(err?.code || err?.errorInfo?.code || "").trim().toLowerCase();
  if (direct.startsWith("auth/")) return direct;
  const msg = String(err?.message || err?.errorInfo?.message || "");
  const m = msg.match(/\(?(auth\/[a-z0-9_-]+)\)?/i);
  return m ? m[1].toLowerCase() : "";
}

function friendlyAuthError(err, { intent = "auth" } = {}) {
  if (isAuthNetworkError(err)) {
    return intent === "google"
      ? "Couldn’t reach Google sign-in. Check your connection, VPN or ad blocker, then try again, or use email and password."
      : AUTH_NETWORK_MESSAGE;
  }
  const code = authErrorCode(err);
  switch (code) {
    case "auth/email-already-in-use":
      return "That email already has an account. Log in instead.";
    case "auth/invalid-email":
      return "Enter a valid email address.";
    case "auth/weak-password":
      return "Choose a stronger password (at least 6 characters).";
    case "auth/user-not-found":
      return "No account found with that email. Sign up instead.";
    case "auth/wrong-password":
    case "auth/invalid-credential":
    case "auth/invalid-login-credentials":
      return intent === "signup"
        ? "Could not create that account. Try a different email or log in."
        : "Incorrect email or password.";
    case "auth/too-many-requests":
      return "Too many sign-in attempts. Wait a few minutes, then try again — or use Continue with Google.";
    case "auth/user-token-expired":
      return "Your session ended because the account password or sign-in changed. Log in again.";
    case "auth/user-disabled":
      return "This account has been disabled. Contact support if that seems wrong.";
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
      return "Sign-in was cancelled.";
    case "auth/popup-blocked":
      return "Your browser blocked the Google sign-in window. Allow pop-ups for supercompress.dev, then try again.";
    case "auth/unauthorized-domain":
      return "This site isn’t authorized for Google sign-in yet. Refresh and try again — if it persists, reply to support.";
    case "auth/operation-not-allowed":
      return "Google sign-in is temporarily unavailable. Try email and password, or refresh and retry.";
    case "auth/internal-error":
    case "auth/operation-not-supported-in-this-environment":
    case "auth/web-storage-unsupported":
      return "Google sign-in couldn’t start in this browser. Allow pop-ups for supercompress.dev, disable strict blockers, then try again — or use email and password.";
    case "auth/account-exists-with-different-credential":
      return "That email is already registered with a different sign-in method. Try Log in with email or Continue with Google.";
    default:
      break;
  }
  const raw = String(err?.message || "").trim();
  if (/auth\/too-many-requests/i.test(raw)) {
    return "Too many sign-in attempts. Wait a few minutes, then try again — or use Continue with Google.";
  }
  if (/^Firebase:\s*Error\s*\(auth\//i.test(raw) || /\(auth\//i.test(raw)) {
    return intent === "google"
      ? "Google sign-in failed. Refresh and try Continue with Google again — or use email and password."
      : "Sign-in failed. Check your email and password, or try Continue with Google.";
  }
  return raw || "Sign-in failed. Try again.";
}

function shouldFallbackGoogleRedirect(err) {
  const code = authErrorCode(err);
  return (
    code === "auth/popup-blocked" ||
    code === "auth/operation-not-supported-in-this-environment" ||
    code === "auth/web-storage-unsupported" ||
    code === "auth/internal-error" ||
    isAuthNetworkError(err)
  );
}

async function signInWithGoogleResilient(authInstance, provider) {
  try {
    return await signInWithPopup(authInstance, provider);
  } catch (err) {
    // With a cross-origin authDomain, browsers that partition storage drop the redirect
    // result and the user lands back on this page signed out with no error. Surface the
    // popup error instead; it says what to do.
    if (!shouldFallbackGoogleRedirect(err) || !redirectSignInWorks()) throw err;
  }
  await signInWithRedirect(authInstance, provider);
  return null;
}

function redirectSignInWorks() {
  return String(cfg?.authDomain || "") === window.location.host;
}

async function getUserToken(user, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await user.getIdToken(i > 0);
    } catch (err) {
      lastErr = err;
      if (!isAuthNetworkError(err) || i === retries) break;
      await sleep(350 + i * 650);
    }
  }
  throw lastErr;
}

function isHostedSite() {
  const host = window.location.hostname;
  return host.endsWith(".vercel.app") || host.includes("supercompress");
}

function show(el) {
  if (!el) return;
  el.classList.remove("hidden");
}
function hide(el) {
  if (!el) return;
  el.classList.add("hidden");
}
function setError(msg) {
  if (!msg) {
    hide(authError);
    authError.textContent = "";
    return;
  }
  let text = String(msg);
  // Last-resort sanitize if a raw Firebase string slips through.
  if (/Firebase:\s*Error\s*\(auth\//i.test(text) || /\(auth\/[a-z0-9_-]+\)/i.test(text)) {
    text = friendlyAuthError({ message: text, code: authErrorCode({ message: text }) });
  }
  authError.textContent = text;
  show(authError);
}

function formatNum(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

/** Parse API dates in the viewer's local calendar (date-only strings are not UTC midnight). */
function parseUserDate(iso) {
  if (iso == null || iso === "") return null;
  if (iso instanceof Date) return Number.isFinite(iso.getTime()) ? iso : null;
  const s = String(iso).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    const local = new Date(y, m - 1, d);
    return Number.isFinite(local.getTime()) ? local : null;
  }
  if (/^\d{10}$/.test(s)) return new Date(Number(s) * 1000);
  if (/^\d{13}$/.test(s)) return new Date(Number(s));
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}

function formatDate(iso) {
  const d = parseUserDate(iso);
  if (!d) return "—";
  const raw = String(iso).trim();
  const hasTime =
    /T\d{2}:\d{2}/.test(raw) ||
    /^\d{10,13}$/.test(raw) ||
    (iso instanceof Date && (d.getHours() || d.getMinutes() || d.getSeconds()));
  if (!hasTime) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  // Full timestamps: local date + time + short zone (e.g. PDT) so the dashboard matches the viewer.
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

function localStoreKey() {
  if (idToken?.startsWith("dev:")) {
    return `sc_dash_keys_${idToken.split(":")[1] || "dev"}`;
  }
  const uid = currentUser?.uid || currentUser?.email || "default";
  return `sc_dash_keys_${uid}`;
}

function readLocalStore() {
  try {
    return JSON.parse(localStorage.getItem(localStoreKey()) || '{"keys":[],"usage":{}}');
  } catch {
    return { keys: [], usage: {} };
  }
}

function writeLocalStore(data) {
  localStorage.setItem(localStoreKey(), JSON.stringify(data));
}

function makeSecret() {
  const rand = () => crypto.randomUUID().replace(/-/g, "");
  return `sc_live_${rand()}${rand().slice(0, 8)}`;
}

function localApiFetch(path, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  const store = readLocalStore();

  if (path === "/api/keys" && method === "GET") {
    return Promise.resolve({ keys: store.keys, usage: store.usage });
  }

  if (path === "/api/keys" && method === "POST") {
    const body = JSON.parse(opts.body || "{}");
    const secret = makeSecret();
    const id = crypto.randomUUID();
    const rec = {
      id,
      name: body.name || "Production",
      prefix: secret.slice(0, 20),
      created_at: new Date().toISOString(),
      last_used_at: null,
    };
    store.keys.unshift(rec);
    store.usage[id] = {
      total_requests: 0,
      total_tokens_in: 0,
      total_tokens_out: 0,
      total_tokens_saved: 0,
    };
    writeLocalStore(store);
    return Promise.resolve({ key: rec, secret });
  }

  const match = path.match(/^\/api\/keys\/([^/]+)$/);
  if (match) {
    const keyId = match[1];
    if (method === "PATCH") {
      const body = JSON.parse(opts.body || "{}");
      const key = store.keys.find((k) => k.id === keyId);
      if (!key) return Promise.reject(new Error("Key not found"));
      key.name = body.name;
      writeLocalStore(store);
      return Promise.resolve({ key });
    }
    if (method === "DELETE") {
      const key = store.keys.find((k) => k.id === keyId);
      if (!key) return Promise.reject(new Error("Key not found"));
      store.keys = store.keys.filter((k) => k.id !== keyId);
      delete store.usage[keyId];
      writeLocalStore(store);
      return Promise.resolve({ key });
    }
  }

  return Promise.reject(new Error(`Unsupported request: ${method} ${path}`));
}

async function detectApiMode() {
  if (isHostedSite()) {
    apiMode = "remote";
    hide($("dash-api-banner"));
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/health`, { method: "GET" });
    if (res.ok) {
      apiMode = "remote";
      hide($("dash-api-banner"));
      return;
    }
  } catch (_) {
    /* static hosting — no API */
  }
  apiMode = "local";
  show($("dash-api-banner"));
}

const FETCH_TIMEOUT = 30000; // 20s timeout for API calls

async function apiFetch(path, opts = {}, retry = true) {
  if (apiMode === "local") return localApiFetch(path, opts);

  await ensureFreshToken(false);
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (idToken) headers.Authorization = `Bearer ${idToken}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT);

  try {
    const res = await fetch(`${API_BASE}${path}`, { ...opts, headers, signal: controller.signal });
    clearTimeout(timeoutId);
    const data = await res.json().catch(() => ({}));

    if (res.status === 401 && retry && auth?.currentUser) {
      await ensureFreshToken(true);
      return apiFetch(path, opts, false);
    }

    if (!res.ok) throw new Error(data.detail || res.statusText || `Request failed (HTTP ${res.status})`);
    // www used to rewrite unknown /api/keys/:id to soft-probe (HTTP 200). Never treat that as success.
    if (data && data.probe === true) {
      throw new Error(data.detail || "API route not found");
    }
    return data;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === "AbortError") {
      throw new Error("Request timed out — server took too long to respond. Try again.");
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadKeysFresh(retries = 6) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const data = await apiFetch(`/api/keys?fresh=1&_=${Date.now()}`);
      keysData = data.keys || [];
      usageData = data.usage || {};
      accountUsage = data.account_usage || null;
      codingAgentUsage = data.coding_agent_usage || {};
      agentPluginLink = data.agent_plugin || { linked: false };
      rememberKeysPayload(data);
      renderKeys();
      renderUsage();
      renderCodingAgents();
      updateStats();
      renderSnippet("dash");
      return data;
    } catch (err) {
      lastErr = err;
      await sleep(200 + i * 250);
    }
  }
  throw lastErr || new Error("Failed to refresh keys");
}

function renderCodingAgents() {
  const tbody = $("coding-tbody");
  const container = $("coding-stats-container");
  const cta = $("coding-cta");
  const connected = $("coding-connected");
  const connectedMeta = $("coding-connected-meta");
  if (!tbody) return;

  const agents = Object.keys(codingAgentUsage);
  const isLinked = Boolean(agentPluginLink?.linked) || agents.length > 0;

  if (agents.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="dash-empty">${
      isLinked
        ? "Linked — waiting for the first compress from a coding agent."
        : "No coding agent usage yet."
    }</td></tr>`;
    if (container) container.classList.toggle("hidden", !isLinked);
    if (cta) cta.classList.toggle("hidden", isLinked);
    if (connected) connected.classList.toggle("hidden", !isLinked);
    if (connectedMeta && isLinked) {
      const when = agentPluginLink.linked_at ? formatDate(agentPluginLink.linked_at) : "";
      const src = agentPluginLink.source ? String(agentPluginLink.source) : "oauth";
      connectedMeta.textContent = when
        ? `Linked via ${src} · ${when}`
        : `Linked via ${src}`;
    }
    if (isLinked) {
      const n = (v) => formatNum(v);
      if ($("coding-total-agents")) $("coding-total-agents").textContent = "0";
      if ($("coding-total-requests")) $("coding-total-requests").textContent = n(0);
      if ($("coding-total-saved")) $("coding-total-saved").textContent = n(0);
      if ($("coding-total-in")) $("coding-total-in").textContent = n(0);
    }
    return;
  }

  // Show stats, hide install CTA (keep connected banner subtle / hide it when stats exist)
  if (container) container.classList.remove("hidden");
  if (cta) cta.classList.add("hidden");
  if (connected) connected.classList.add("hidden");

  // Update summary
  let totalReqs = 0, totalIn = 0, totalOut = 0, totalSaved = 0;
  for (const agent of Object.values(codingAgentUsage)) {
    totalReqs += agent.requests || 0;
    totalIn += agent.tokens_in || 0;
    totalOut += agent.tokens_out || 0;
    totalSaved += agent.tokens_saved || 0;
  }
  const n = (v) => formatNum(v);
  $("coding-total-agents").textContent = agents.length;
  $("coding-total-requests").textContent = n(totalReqs);
  $("coding-total-saved").textContent = n(totalSaved);
  $("coding-total-in").textContent = n(totalIn);

  // Render table
  tbody.innerHTML = agents
    .sort((a, b) => (codingAgentUsage[b].requests || 0) - (codingAgentUsage[a].requests || 0))
    .map((name) => {
      const a = codingAgentUsage[name];
      const savedPct = a.tokens_in > 0 ? Math.round((a.tokens_saved / a.tokens_in) * 100) : 0;
      const icon = agentIcon(name);
      return `<tr>
        <td><strong>${icon} ${escapeHtml(name)}</strong></td>
        <td>${a.requests || 0}</td>
        <td>${n(a.tokens_in || 0)}</td>
        <td>${n(a.tokens_out || 0)}</td>
        <td>${n(a.tokens_saved || 0)}</td>
        <td>${savedPct}%</td>
        <td>${formatDate(a.last_seen)}</td>
      </tr>`;
    })
    .join("");
}

function agentIcon(name) {
  const key = String(name || "").toLowerCase().replace(/_/g, "-");
  const icons = {
    cursor: "🖱️",
    windsurf: "🏄",
    continue: "▶️",
    cline: "🤖",
    "claude-code": "🧠",
    aider: "🤝",
    copilot: "👻",
    codex: "📝",
    mcp: "🔌",
    "openai-client": "🔵",
    "api-client": "🔌",
  };
  return icons[key] || "⚡";
}

async function loadKeys() {
  try {
    const data = await apiFetch("/api/keys");
    keysData = data.keys || [];
    usageData = data.usage || {};
    accountUsage = data.account_usage || null;
    codingAgentUsage = data.coding_agent_usage || {};
    agentPluginLink = data.agent_plugin || { linked: false };
    rememberKeysPayload(data);
    renderKeys();
    renderUsage();
    renderCodingAgents();
    updateStats();
    renderSnippet("dash");
    await ensureDefaultKey();
    renderActivationChecklist();
    if (lastBillingSub) renderPaygNudge(lastBillingSub);
  } catch (err) {
    keysGrid.innerHTML = `<p class="dash-empty">Failed to load keys: ${escapeHtml(err.message)}</p>`;
  }
}

async function ensureDefaultKey() {
  if (apiMode !== "remote" || keysData.length > 0 || defaultKeyProvisioning) return;
  defaultKeyProvisioning = true;
  try {
    const data = await apiFetch("/api/keys", {
      method: "POST",
      body: JSON.stringify({ name: "Default" }),
    });
    if (!data?.key || !data?.secret) return;
    lastCreatedSecret = data.secret;
    saveSecret(data.secret);
    keysData = [data.key];
    usageData[data.key.id] = usageData[data.key.id] || {
      total_requests: 0,
      total_tokens_in: 0,
      total_tokens_out: 0,
      total_tokens_saved: 0,
    };
    renderKeys();
    renderUsage();
    updateStats();
    renderSnippet("dash");
    $("secret-value").textContent = data.secret;
    renderSnippet("modal");
    show($("modal-secret"));
  } catch (err) {
    console.error("Default API key provisioning failed", err);
  } finally {
    defaultKeyProvisioning = false;
  }
}

function storedSecret() {
  return memorySecret || "";
}

function saveSecret(secret) {
  memorySecret = secret ? String(secret) : "";
}

async function sendTestRequest() {
  if (!keysData.length) {
    alert("Create an API key first.");
    return;
  }

  let secret = storedSecret();
  if (!secret) {
    secret = prompt("Paste your sc_live_… key to send a test compress request:");
    if (!secret?.trim()) return;
    secret = secret.trim();
    saveSecret(secret);
  }

  const btn = $("btn-test-key");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Sending…";
  }

  const prefix = secret.slice(0, 16);
  const keyMatch = keysData.find((k) => k.prefix === prefix) || keysData[0];
  const beforeReq = usageData[keyMatch.id]?.total_requests || 0;

  try {
    const res = await fetch(`${apiBaseUrl()}/api/v1/compress`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": secret,
      },
      body: JSON.stringify({
        context:
          "def fetch_user(row_id):\n    return None if row_id is missing else User(row_id)\n\n" +
          Array.from({ length: 40 }, (_, i) => `# context line ${i}: agent padding`).join("\n"),
        query: "What does fetch_user return when the row is missing?",
        budget_ratio: 0.35,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || res.statusText || "Request failed");

    await loadKeysFresh(8);

    const afterReq = usageData[keyMatch.id]?.total_requests || 0;
    if (afterReq > beforeReq) {
      alert(`Test OK — ${data.kept_tokens}/${data.original_tokens} tokens kept. Usage updated (${afterReq} requests).`);
    } else {
      alert(`Test OK — ${data.kept_tokens}/${data.original_tokens} tokens kept. Usage may take a moment; try Refresh usage.`);
    }
  } catch (err) {
    alert(err.message || "Test request failed");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Send test request";
    }
  }
}

async function showDashboard(user, { isNewUser = false } = {}) {
  // Onboarding is a full page — redirect before painting dashboard chrome.
  try {
    await detectApiMode();
  } catch (_) {}
  let celebrateAfter = false;
  try {
    const gate = requestedDashboardPanel() === "billing"
      ? false
      : await onboarding.maybeShow({ forceNew: Boolean(isNewUser), phase: "gate" });
    if (gate === true) return;
    celebrateAfter = gate === "celebrate";
  } catch (_) {}

  // Transition to dashboard view
  hide(viewAuth);
  show(viewDash);
  show($("dash-profile"));
  setNavCtaLoggedIn(true);
  const name = user.displayName || user.email?.split("@")[0] || "User";
  const nameEl = $("dash-profile-name");
  if (nameEl) nameEl.textContent = name;
  const emailEl = $("dash-profile-email");
  if (emailEl) emailEl.textContent = user.email || "";
  const initialEl = $("dash-profile-initial");
  if (initialEl) initialEl.textContent = name.charAt(0).toUpperCase();
  // Change password is email/password accounts only — hide for Google-only sign-in.
  const changePw = $("dash-change-password");
  if (changePw) {
    if (userHasPasswordProvider(user)) show(changePw);
    else hide(changePw);
  }
  window.scrollTo(0, 0);
  // Async data loading — errors are caught per-function, won't break dashboard
  try {
    await loadKeys();
  } catch (_) {}
  try {
    renderSnippet("dash");
  } catch (_) {}
  try {
    await loadSubscription();
  } catch (_) {}
  // Deep-link: /dashboard?panel=analytics (and friends)
  try {
    const panel = requestedDashboardPanel();
    if (panel && panel !== "keys") openDashboardPanel(panel, { updateUrl: false });
  } catch (_) {}
  initBilling();
  if (celebrateAfter) {
    try {
      onboarding.showCelebrate();
    } catch (_) {}
  }
}

function showAuth() {
  show(viewAuth);
  hide(viewDash);
  hide($("dash-profile"));
  setNavCtaLoggedIn(false);
}

function setNavCtaLoggedIn(loggedIn) {
  for (const id of ["dash-nav-cta", "dash-nav-cta-mobile", "dash-nav-cta-drawer", "dash-nav-login-drawer"]) {
    const el = $(id);
    if (!el) continue;
    el.classList.toggle("hidden", Boolean(loggedIn));
  }
}

function cleanAuthQuery() {
  if (!window.history?.replaceState) return;
  const url = new URL(window.location.href);
  let changed = false;
  for (const key of ["signup", "mode", "connect", "oauth", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "resource", "scope", "response_type", "source"]) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) {
    const next = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, "", next || "/dashboard");
  }
}

function connectCodeFromUrl() {
  const params = new URLSearchParams(window.location.search);
  return (params.get("connect") || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

const OAUTH_PENDING_KEY = "sc_oauth_pending_v1";
let enterDashboardPromise = null;

function stashOauthAuthorize(params) {
  if (!params?.client_id || !params?.redirect_uri || !params?.code_challenge) return;
  try {
    sessionStorage.setItem(
      OAUTH_PENDING_KEY,
      JSON.stringify({ ...params, stashed_at: Date.now() })
    );
  } catch {
    /* private mode / blocked storage */
  }
}

function clearStashedOauthAuthorize() {
  try {
    sessionStorage.removeItem(OAUTH_PENDING_KEY);
  } catch {
    /* ignore */
  }
}

function readStashedOauthAuthorize() {
  try {
    const raw = sessionStorage.getItem(OAUTH_PENDING_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data?.client_id || !data?.redirect_uri || !data?.code_challenge) return null;
    if (data.stashed_at && Date.now() - Number(data.stashed_at) > 30 * 60 * 1000) {
      clearStashedOauthAuthorize();
      return null;
    }
    return {
      client_id: String(data.client_id),
      redirect_uri: String(data.redirect_uri),
      code_challenge: String(data.code_challenge),
      code_challenge_method: String(data.code_challenge_method || "S256"),
      state: String(data.state || ""),
      resource: String(data.resource || "https://www.supercompress.dev/api/mcp"),
      scope: String(data.scope || "mcp"),
      response_type: "code",
    };
  } catch {
    return null;
  }
}

function oauthAuthorizeFromUrl() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("oauth") === "1" || params.get("response_type") === "code") {
    const clientId = (params.get("client_id") || "").trim();
    const redirectUri = (params.get("redirect_uri") || "").trim();
    const challenge = (params.get("code_challenge") || "").trim();
    if (clientId && redirectUri && challenge) {
      const oauth = {
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: (params.get("code_challenge_method") || "S256").trim() || "S256",
        state: params.get("state") || "",
        resource: params.get("resource") || "https://www.supercompress.dev/api/mcp",
        scope: params.get("scope") || "mcp",
        response_type: "code",
      };
      // Survive Google signInWithRedirect round-trips that drop query params.
      stashOauthAuthorize(oauth);
      return oauth;
    }
  }
  return readStashedOauthAuthorize();
}

async function completeOauthAuthorize(params) {
  if (!params?.client_id) return null;
  const res = await apiFetch("/api/oauth/approve", {
    method: "POST",
    body: JSON.stringify(params),
  });
  if (res?.redirect_to) {
    clearStashedOauthAuthorize();
    window.location.href = res.redirect_to;
    return res;
  }
  throw new Error(res?.error_description || res?.detail || "OAuth approve failed");
}

async function completeDeviceConnect(code) {
  const cleanCode = String(code || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!cleanCode || cleanCode.length < 6) return null;
  const params = new URLSearchParams(window.location.search);
  const source = (params.get("source") || "oauth").trim().slice(0, 40) || "oauth";
  const res = await apiFetch("/api/connect-device", {
    method: "POST",
    body: JSON.stringify({ code: cleanCode, source }),
  });
  if (res?.secret) {
    lastCreatedSecret = res.secret;
    saveSecret(res.secret);
  }
  if (res?.agent_plugin?.linked) {
    agentPluginLink = res.agent_plugin;
  } else {
    agentPluginLink = { linked: true, source, linked_at: new Date().toISOString() };
  }
  cleanAuthQuery();
  return res;
}

async function triggerWelcomeEmail(user, { isNewUser = false } = {}) {
  if (!user?.email || !idToken) return;
  try {
    await apiFetch("/api/account?op=welcome", {
      method: "POST",
      body: JSON.stringify({
        is_new_user: Boolean(isNewUser),
        email: user.email || "",
        display_name: user.displayName || "",
        creation_time: user.metadata?.creationTime || null,
        source: isNewUser ? "signup" : "dashboard_login",
      }),
    });
  } catch (err) {
    console.warn("Welcome email trigger failed", err);
  }
}

async function enterDashboard(user, { isNewUser = false } = {}) {
  // getRedirectResult + onAuthStateChanged both fire after Google redirect —
  // serialize so we only approve / paint once.
  if (enterDashboardPromise) return enterDashboardPromise;
  enterDashboardPromise = (async () => {
    authResolved = true;
    const prevUid = keysCacheUid();
    const nextUid = user?.uid || null;
    if (prevUid && nextUid && prevUid !== nextUid) clearKeysCache();
    idToken = await getUserToken(user);
    currentUser = user;
    saveSession({
      mode: "firebase",
      uid: user.uid,
      email: user.email || "",
      displayName: user.displayName || user.email?.split("@")[0] || "User",
    });
    // Before the OAuth and device-link paths: both can leave without reaching onboarding.
    await claimCreatorRef(apiFetch);
    const connectCode = connectCodeFromUrl();
    const oauthParams = oauthAuthorizeFromUrl();
    let deviceLinked = false;
    if (oauthParams) {
      try {
        await completeOauthAuthorize(oauthParams);
        return; // browser navigates to client redirect
      } catch (err) {
        console.warn("OAuth approve failed", err);
        setError(err.message || "Could not authorize MCP client — try again.");
      }
    } else if (connectCode) {
      for (let attempt = 0; attempt < 3 && !deviceLinked; attempt++) {
        try {
          await completeDeviceConnect(connectCode);
          deviceLinked = true;
          const ok = $("auth-error");
          if (ok) {
            ok.textContent = "Coding agent linked. You can return to the terminal — connect finished automatically.";
            ok.style.color = "#166534";
            show(ok);
            setTimeout(() => {
              ok.style.color = "";
              hide(ok);
            }, 8000);
          }
        } catch (err) {
          console.warn("Device connect failed", err);
          if (attempt === 2) {
            setError(err.message || "Account connection failed — refresh this page or re-run connect.");
          } else {
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          }
        }
      }
      // Keep ?connect= on failure so a refresh can retry auto-link.
      if (!deviceLinked) {
        /* leave URL */
      }
    } else {
      cleanAuthQuery();
      setError("");
    }
    // Fire-and-forget founder welcome for new signups (deduped server-side).
    void triggerWelcomeEmail(user, { isNewUser });
    await showDashboard(user, { isNewUser });
  })().finally(() => {
    enterDashboardPromise = null;
  });
  return enterDashboardPromise;
}

/* ── Billing / Plans ── */

async function loadSubscription() {
  const statusCard = $("billing-status-card");
  if (!statusCard) return;

  try {
    await syncProAfterCheckout();
    const sub = await apiFetch("/api/billing");
    lastBillingSub = sub;
    renderSubscription(sub);
    renderPaygNudge(sub);
    renderActivationChecklist();
  } catch (err) {
    statusCard.innerHTML = `<p class="dash-empty" style="padding:20px">Could not load billing info: ${escapeHtml(err.message)}</p>`;
  }
}

function totalTokensIn() {
  let tokens = 0;
  for (const snap of Object.values(usageData || {})) {
    tokens += snap.total_tokens_in || 0;
  }
  return tokens;
}

function totalRequests() {
  let reqs = 0;
  for (const snap of Object.values(usageData || {})) {
    reqs += snap.total_requests || 0;
  }
  return reqs;
}

function billingUsageState(sub = {}) {
  const freeCap = Number(sub.free_tokens_per_month ?? sub.tokens_per_month ?? 1_000_000);
  const used = Number(sub.tokens_used_this_period ?? 0);
  const payg = !!(sub.payg_enabled || sub.unlimited || (sub.plan && sub.plan !== "free"));
  const wallet = !!(sub.credit_wallet || (payg && sub.credit_balance_usd != null));
  const freeUsed = sub.free_tokens_remaining === 0 || used >= freeCap;
  const limitHit = !(Number(sub.credit_balance_usd) > 0) && !sub.unlimited &&
    !!(sub.limit_reached || sub.paywall || (freeUsed && (!payg || wallet)));
  return { freeCap, used, payg, limitHit };
}

/* ── SuperCompress Pro (7-day free trial, auto-renew, cancel anytime) ── */

function proMoney(n) {
  const v = Number(n);
  return `$${v % 1 ? v.toFixed(2) : v}`;
}

function proDate(iso) {
  const d = new Date(iso);
  return Number.isFinite(d.getTime())
    ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : "";
}

function proSaleEnd(iso) {
  const d = new Date(new Date(iso).getTime() - 1000);
  return Number.isFinite(d.getTime())
    ? d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "America/Los_Angeles" })
    : "";
}

function renderProCard(sub) {
  const pro = sub.pro || { status: "none", active: false };
  const offer = sub.pro_offer;
  if (!offer && !pro.active) return "";
  const sale = offer?.sale && offer.sale.active ? offer.sale : null;
  const includedM = Math.round(Number(offer?.included_tokens || 1e8) / 1e6);

  if (pro.active) {
    const canceling = Boolean(sub.cancel_at_period_end) || pro.cancel_at_period_end;
    const end = proDate(pro.period_end);
    const line = pro.trialing
      ? canceling
        ? `Free trial, ends ${end}. Auto-renew is off, so you won't be charged.`
        : `Free trial, ends ${end}. Then it renews automatically. Cancel before then and you won't be charged.`
      : canceling
        ? `Auto-renew is off. Pro stays on until ${end}.`
        : `Renews ${end}. ${includedM}M compressed tokens a month included.`;
    return `
      <div class="dash-pro-card dash-pro-card--active">
        <div class="dash-pro-card-copy">
          <div class="dash-pro-card-kicker">${pro.trialing ? "Pro · free trial" : "Pro"}</div>
          <p>${escapeHtml(line)}</p>
        </div>
        <div class="dash-pro-card-actions">
          ${canceling
            ? `<button type="button" class="btn-brand" id="btn-pro-reactivate">Turn auto-renew on</button>`
            : `<button type="button" class="btn-brand dash-pro-btn-quiet" id="btn-pro-cancel">${pro.trialing ? "Cancel trial" : "Cancel Pro"}</button>`}
        </div>
      </div>`;
  }

  const trial = offer.trial_eligible !== false;
  const price = sale
    ? `<s>${proMoney(offer.price_usd)}</s> <strong>${proMoney(sale.price_usd)}/mo</strong> for ${sale.months} months`
    : `<strong>${proMoney(offer.price_usd)}/mo</strong>`;
  return `
    <div class="dash-pro-card${sub.trial_required ? " dash-pro-card--required" : ""}" ${sub.trial_required ? 'role="alert"' : ""}>
      <div class="dash-pro-card-copy">
        <div class="dash-pro-card-kicker">${sale ? `Black Friday · ${sale.percent_off}% off Pro` : "SuperCompress Pro"}</div>
        <h2>${trial ? `Try Pro free for ${offer.trial_days} days` : "Upgrade to Pro"}</h2>
        <p>${includedM}M compressed tokens a month for every agent you run. ${trial ? "$0 today, then " : ""}${price}. Renews automatically, cancel anytime.${sale ? ` Ends ${escapeHtml(proSaleEnd(sale.ends_at))}.` : ""}</p>
      </div>
      <div class="dash-pro-card-actions">
        <button type="button" class="btn-brand" id="btn-pro-start">${trial ? "Start free trial" : "Start Pro"}</button>
      </div>
    </div>`;
}

function bindProCard() {
  $("btn-pro-start")?.addEventListener("click", handleStartProTrial);
  $("btn-pro-cancel")?.addEventListener("click", () => handleProCancel(true));
  $("btn-pro-reactivate")?.addEventListener("click", () => handleProCancel(false));
}

async function handleStartProTrial() {
  const btn = $("btn-pro-start");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Opening checkout…";
  }
  try {
    const data = await apiFetch("/api/billing", {
      method: "POST",
      body: JSON.stringify({ action: "start_pro_trial", return_to: "dashboard", source: "dashboard" }),
    });
    if (data?.url) {
      window.location.href = data.url;
      return;
    }
    throw new Error("Checkout did not return a link.");
  } catch (err) {
    alert(err?.message || "Could not start the trial. Try again.");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Start free trial";
    }
  }
}

async function handleProCancel(cancel) {
  const pro = lastBillingSub?.pro || {};
  if (cancel) {
    const ok = confirm(
      pro.trialing
        ? "Cancel your free trial? You won't be charged, and Pro stays on until the trial ends."
        : "Turn off auto-renew? Pro stays on until the end of this billing period."
    );
    if (!ok) return;
  }
  try {
    const data = await apiFetch("/api/billing", {
      method: "POST",
      body: JSON.stringify({ action: cancel ? "cancel_pro" : "reactivate_pro" }),
    });
    if (data?.message) alert(data.message);
  } catch (err) {
    alert(err?.message || "Could not update Pro. Try Manage billing instead.");
  }
  loadSubscription();
}

/** Back from Pro Checkout on the dashboard: pull the new subscription in right away. */
async function syncProAfterCheckout() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("pro") !== "started") return;
    await apiFetch("/api/billing", { method: "POST", body: JSON.stringify({ action: "sync_pro" }) });
    params.delete("pro");
    params.delete("session_id");
    const qs = params.toString();
    window.history?.replaceState({}, "", `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`);
  } catch (_) {
    /* webhook will catch up */
  }
}

function renderPaygNudge(sub) {
  const banner = $("dash-payg-banner");
  if (!banner) return;
  if (sub?.trial_required || sub?.pro?.active) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }
  const { freeCap, used, payg, limitHit } = billingUsageState(sub);

  if (payg && !limitHit) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }

  const pct = freeCap > 0 ? Math.min(100, (Math.min(used, freeCap) / freeCap) * 100) : 0;
  const hasUse = used > 0 || totalRequests() > 0;

  let tone = "";
  let title = "Never hard-stop.";
  let copy = "";
  let cta = "Add $10 credits";

  if (limitHit) {
    tone = "dash-payg-banner--blocked";
    title = "Compression paused — credits needed";
    copy =
      `You've hit your free ${formatNum(freeCap)} tokens this month (${formatNum(used)} used). ` +
      `Add $10 in prepaid credits to continue — $0.10 per 1M tokens after free. No automatic charges unless you opt in.`;
  } else if (pct >= 80) {
    tone = "dash-payg-banner--urgent";
    copy = `You've used ${Math.round(pct)}% of your free 1M tokens. Add credits now so compression never hard-stops — $0.10/1M after free.`;
  } else if (pct >= 50) {
    tone = "dash-payg-banner--warn";
    copy = `Halfway through your free 1M this month. Add credits so a busy agent week doesn't cut you off.`;
  } else if (hasUse) {
    tone = "";
    copy =
      "Nice — first compress landed. Add credits so compression never hard-stops. $0.10/1M" + (freeCap > 0 ? " after your free allowance." : ".");
  } else {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }

  banner.className = `dash-payg-banner ${tone}`.trim();
  banner.innerHTML = `
    <div class="dash-payg-banner-copy">
      <p><strong>${escapeHtml(title)}</strong> ${escapeHtml(copy)}</p>
      ${limitHit ? `<p class="dash-payg-banner-price">$10 minimum · review payment in checkout</p>` : ""}
    </div>
    <button type="button" class="btn-brand dash-payg-banner-cta" id="btn-payg-nudge">${escapeHtml(cta)}</button>
  `;
  $("btn-payg-nudge")?.addEventListener("click", () => {
    // Jump to billing panel then open Stripe
    document.querySelector('.dash-topnav-item[data-panel="billing"]')?.click();
    handleEnablePayg();
  });

}

function renderActivationChecklist() {
  /* Activation checklist removed from dashboard UI. */
}

function billingMeterOpts(track) {
  const pct = Number(track?.dataset?.usagePct);
  return {
    progress: (Number.isFinite(pct) ? pct : 0) / 100,
    color: track?.dataset?.usageColor || "brand",
  };
}

function watchBillingMeter(track) {
  if (!track || track._dkMeterObs || typeof ResizeObserver !== "function") return;
  const obs = new ResizeObserver(() => {
    if (!track.isConnected) {
      obs.disconnect();
      return;
    }
    if (document.getElementById("panel-billing")?.classList.contains("hidden")) return;
    const kit = window.DitherKitLite;
    if (!kit?.renderDitherMeter) return;
    kit.renderDitherMeter(track, { ...billingMeterOpts(track), bloom: "aura" });
  });
  obs.observe(track);
  track._dkMeterObs = obs;
}

function paintBillingUsageMeter(track, { animate = true } = {}) {
  const kit = window.DitherKitLite;
  if (!track || !kit?.renderDitherMeter) return;
  watchBillingMeter(track);
  if (document.getElementById("panel-billing")?.classList.contains("hidden")) return;
  kit.stopMeterDitherLoop?.(track);
  if (typeof track._dkMeterCancel === "function") {
    track._dkMeterCancel();
    track._dkMeterCancel = null;
  }
  const opts = { ...billingMeterOpts(track), bloom: "aura" };
  const target = Number(opts.progress) || 0;
  const paint = (p) => {
    if (!track.isConnected) return;
    kit.renderDitherMeter(track, { ...opts, progress: target * p });
  };
  const finish = () => {
    paint(1);
    kit.startMeterDitherLoop?.(track, opts);
  };
  if (!animate || !kit.animateChart) {
    requestAnimationFrame(() => requestAnimationFrame(finish));
    return;
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!track.isConnected) return;
      if (track.getBoundingClientRect().width < 16) {
        finish();
        return;
      }
      track._dkMeterCancel = kit.animateChart((p) => {
        paint(p);
        if (p > 0.98) finish();
      }, 900);
    });
  });
}

function renderSubscription(sub) {
  const statusCard = $("billing-status-card");
  if (!statusCard) return;
  lastBillingSub = sub;

  const { freeCap, used, payg, limitHit } = billingUsageState(sub);
  const freeUsed = Math.min(used, freeCap);
  const pct = freeCap > 0 ? Math.min(100, Math.round((freeUsed / freeCap) * 10000) / 100) : 100;
  const fillClass = pct >= 90 ? "dash-billing-usage-fill--full" : pct >= 70 ? "dash-billing-usage-fill--high" : "";
  const meterColor = pct >= 90 ? "red" : pct >= 70 ? "orange" : "brand";
  const creditWallet = !!(sub.credit_wallet || (payg && sub.credit_balance_usd != null));
  const creditBalance = Number(sub.credit_balance_usd);
  const hasCreditBalance = Number.isFinite(creditBalance);
  // Prepaid balance left means compress still works past the free allowance — not paused.
  const overageUsd = Number(sub.estimated_overage_usd || 0);
  const billable = sub.billable_tokens || Math.max(0, used - freeCap);

  const title = limitHit ? "Paused — credits needed" : payg || creditWallet ? "Pay as you go" : freeCap > 0 ? "Free allowance" : "No plan yet";
  const badge = limitHit ? "LOCKED" : payg || creditWallet
    ? (sub.cancel_at_period_end ? "cancels at period end" : (sub.status || "active"))
    : freeCap > 0 ? "free" : "not started";

  const trialRequired = Boolean(sub.trial_required);
  // Accounts without a monthly allowance should not be shown the 1M free plan.
  document.querySelector('#plans-grid [data-plan="free"]')?.classList.toggle("hidden", !(freeCap > 0));
  statusCard.innerHTML = `
    ${renderProCard(sub)}
    ${limitHit && !trialRequired ? `
      <div class="dash-paywall-lock" role="alert">
        <div class="dash-paywall-lock-kicker">Paywall</div>
        <h2>Compression is paused</h2>
        <p>You used your free <strong>${formatNum(freeCap)}</strong> tokens this month (<strong>${formatNum(used)}</strong> in). Add credits to unlock — <strong>$0.10 / 1M</strong> after free.</p>
        <button type="button" class="btn-brand dash-paywall-lock-cta" id="btn-paywall-unlock">Add $10 credits</button>
      </div>
    ` : ""}
    <div class="dash-billing-status-active">
      <div class="dash-billing-status-info">
        <h2>${escapeHtml(title)}</h2>
        <p>
          <span class="dash-billing-status-badge${limitHit ? " dash-billing-status-badge--locked" : ""}">${escapeHtml(badge)}</span>
          ${hasCreditBalance
            ? `<span style="margin-left:8px;font-size:13px;color:var(--text-body)">Credit balance <strong>$${creditBalance.toFixed(2)}</strong></span>`
            : payg && sub.has_active_subscription
              ? `<span style="margin-left:8px;font-size:13px;color:var(--text-body)">Period ends ${formatDate(sub.period_end)}</span>`
              : `<span style="margin-left:8px;font-size:13px;color:var(--text-body)">${freeCap > 0 ? `${formatNum(freeCap)} free tokens each month · then $0.10 / 1M` : "Start a free trial or add credits to compress"}</span>`
          }
        </p>
      </div>
      <div class="dash-billing-status-actions">
        ${payg || creditWallet
          ? `
            <button type="button" class="btn-brand" id="btn-enable-payg-top">Add credits</button>
            <button type="button" class="btn-brand" id="btn-manage-billing" style="background:var(--text-muted)">Manage billing</button>
            ${sub.cancel_at_period_end
              ? `<button type="button" class="btn-brand" id="btn-reactivate-billing" style="background:#059669">Reactivate</button>`
              : `<button type="button" class="btn-brand" id="btn-cancel-billing" style="background:var(--text-muted)">Disable PAYG</button>`
            }
          `
          : `<button type="button" class="btn-brand" id="btn-enable-payg-top">${limitHit ? "Unlock — add credits" : "Add credits"}</button>`
        }
      </div>
    </div>
    ${freeCap > 0 ? `<div class="dash-billing-usage-bar-wrap">
      <div class="dash-billing-usage-bar-label">
        <span><strong>${formatNum(freeUsed)}</strong> / ${formatNum(freeCap)} free tokens used</span>
        <span>${pct}%</span>
      </div>
      <div class="dash-billing-usage-track" data-usage-pct="${pct}" data-usage-color="${meterColor}">
        <div class="dash-billing-usage-fill ${fillClass}" style="width:${pct}%"></div>
      </div>
    </div>` : ""}
    ${creditWallet || hasCreditBalance
      ? `<p style="margin:12px 0 0;font-size:13px;color:var(--text-body)">Prepaid wallet at $0.10 / 1M${freeCap > 0 ? " after free" : ""}. Load $${Number(sub.min_credit_limit_usd || 10)}+ (about ${Math.round(Number(sub.min_credit_limit_usd || 10) / Number(sub.usd_per_million || 0.1))}M+ tokens).</p>`
      : payg && billable > 0
      ? `<p style="margin:12px 0 0;font-size:13px;color:var(--text-body)">Overage this month: <strong>${formatNum(billable)}</strong> tokens (~$${overageUsd.toFixed(2)} estimated)</p>`
      : payg
        ? `<p style="margin:12px 0 0;font-size:13px;color:var(--text-body)">No overage yet. Usage${freeCap > 0 ? ` beyond ${formatNum(freeCap)}` : ""} bills at $0.10 / 1M tokens.</p>`
        : pct >= 100 && freeCap > 0
          ? `<p style="margin:12px 0 0;font-size:14px;color:#b91c1c;font-weight:600">Free allowance used. Add credits to keep compressing.</p>`
          : ""
    }
  `;

  $("btn-paywall-unlock")?.addEventListener("click", () => handleEnablePayg());
  bindProCard();
  paintBillingUsageMeter(statusCard.querySelector(".dash-billing-usage-track"));
  // Update plan cards
  document.querySelectorAll(".dash-plan-card").forEach((card) => {
    const plan = card.dataset.plan;
    const isFreeCard = plan === "free";
    const isPaygCard = plan === "payg";
    if (isFreeCard) card.classList.toggle("hidden", Boolean(sub.trial_required));
    card.classList.toggle("dash-plan-card--current", isFreeCard ? !payg : payg);
    const cta = card.querySelector(".dash-plan-cta");
    if (!cta) return;

    if (isFreeCard) {
      cta.innerHTML = `<span class="dash-plan-current-label">${payg ? "Still included" : "Current"}</span>`;
    } else if (isPaygCard) {
      cta.innerHTML = `<button type="button" class="dash-plan-btn btn-brand" data-plan-btn="payg">Add credits</button>`;
    }
  });

  document.querySelectorAll("[data-plan-btn]").forEach((btn) => {
    btn.addEventListener("click", () => handleEnablePayg());
  });

  const enableTop = $("btn-enable-payg-top");
  if (enableTop) enableTop.addEventListener("click", handleEnablePayg);

  const manageBtn = $("btn-manage-billing");
  if (manageBtn) manageBtn.addEventListener("click", handleManageBilling);

  const cancelBtn = $("btn-cancel-billing");
  if (cancelBtn) cancelBtn.addEventListener("click", handleCancelSubscription);

  const reactivateBtn = $("btn-reactivate-billing");
  if (reactivateBtn) reactivateBtn.addEventListener("click", handleReactivateSubscription);
}

function creditLimitsFromSub(sub) {
  const min = Number(sub?.min_credit_limit_usd);
  const max = Number(sub?.max_credit_limit_usd);
  const def = Number(sub?.default_credit_limit_usd);
  const rate = Number(sub?.usd_per_million);
  return {
    min: Number.isFinite(min) && min > 0 ? min : 10,
    max: Number.isFinite(max) && max > 0 ? max : 1000,
    def: Number.isFinite(def) && def > 0 ? def : 10,
    rate: Number.isFinite(rate) && rate > 0 ? rate : 0.1,
  };
}

function syncCreditsHint() {
  const input = $("credits-amount");
  const hint = $("credits-hint");
  if (!input || !hint) return;
  const { min, max, rate } = creditLimitsFromSub(lastBillingSub);
  const raw = Number(input.value);
  const amount = Number.isFinite(raw) ? raw : 0;
  const tokensM = rate > 0 ? Math.round((amount / rate) * 10) / 10 : 0;
  const tokensLabel = Number.isFinite(amount) && amount > 0
    ? `About ${tokensM}M tokens after free`
    : "Enter an amount";
  hint.textContent = `${tokensLabel} · $${rate}/1M`;
}

function syncCreditsPresets(amount) {
  document.querySelectorAll(".dash-credits-preset").forEach((btn) => {
    const preset = Number(btn.dataset.amount);
    btn.classList.toggle("active", Number.isFinite(amount) && preset === amount);
  });
}

function openCreditsModal() {
  const modal = $("modal-credits");
  if (!modal) {
    alert("Credit checkout is unavailable. Refresh the dashboard and try again.");
    return;
  }
  const { min, max, rate } = creditLimitsFromSub(lastBillingSub);
  const input = $("credits-amount");
  const err = $("credits-error");
  const title = $("credits-modal-title");
  const lead = $("credits-modal-lead");
  const payg = !!(lastBillingSub?.payg_enabled || lastBillingSub?.credit_wallet);
  const balance = Number(lastBillingSub?.credit_balance_usd || 0);

  const afterFree = Number(lastBillingSub?.free_tokens_per_month ?? 1_000_000) > 0;
  if (title) title.textContent = payg ? "Add credits" : "Unlock with credits";
  if (lead) {
    lead.textContent = payg
      ? `Balance $${balance.toFixed(2)}. $0.10 = 1M tokens${afterFree ? " after free" : ""}. $10 ≈ ${Math.round(10 / rate)}M tokens.`
      : `$0.10 = 1M tokens${afterFree ? " after your free monthly allowance" : ""}. $10 ≈ ${Math.round(10 / rate)}M tokens.`;
  }
  if (input) {
    input.min = String(min);
    input.max = String(max);
    input.value = String(min);
  }
  if (err) {
    err.textContent = "";
    err.classList.add("hidden");
  }
  const auto = $("credits-auto-recharge");
  if (auto) {
    auto.checked = false;
  }
  syncCreditsPresets(Number(input?.value));
  syncCreditsHint();
  modal.classList.remove("hidden");
  input?.focus();
  input?.select();
}

function closeCreditsModal() {
  $("modal-credits")?.classList.add("hidden");
}

function initCreditsModal() {
  const modal = $("modal-credits");
  if (!modal || modal.dataset.bound === "1") return;
  modal.dataset.bound = "1";

  document.querySelectorAll(".dash-credits-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const amount = Number(btn.dataset.amount);
      const input = $("credits-amount");
      if (input && Number.isFinite(amount)) {
        input.value = String(amount);
        syncCreditsPresets(amount);
        syncCreditsHint();
      }
    });
  });

  $("credits-amount")?.addEventListener("input", () => {
    syncCreditsPresets(Number($("credits-amount")?.value));
    syncCreditsHint();
  });

  $("btn-cancel-credits")?.addEventListener("click", closeCreditsModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeCreditsModal();
  });

  $("btn-confirm-credits")?.addEventListener("click", async () => {
    const { min, max } = creditLimitsFromSub(lastBillingSub);
    const raw = Number($("credits-amount")?.value);
    const err = $("credits-error");
    if (!Number.isFinite(raw) || raw < min || raw > max) {
      if (err) {
        err.textContent = `Enter an amount between $${min} and $${max}.`;
        err.classList.remove("hidden");
      }
      return;
    }
    const amount = Math.round(raw * 100) / 100;
    const autoRecharge = Boolean($("credits-auto-recharge")?.checked);
    const submit = $("btn-confirm-credits");
    if (submit) {
      submit.disabled = true;
      submit.textContent = "Opening checkout…";
    }
    try {
      await handleEnablePaygCheckout(amount, autoRecharge);
    } finally {
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Continue to checkout";
      }
    }
  });
}

function handleEnablePayg() {
  openCreditsModal();
}

async function handleEnablePaygCheckout(creditUsd, autoRecharge = false) {
  if (apiMode === "local") {
    alert("Stripe billing is not available in local/dev mode. Set up production with STRIPE_SECRET_KEY on Vercel.");
    return;
  }

  const { min, max } = creditLimitsFromSub(lastBillingSub);
  const amount = Math.round(Number(creditUsd) * 100) / 100;
  if (!Number.isFinite(amount) || amount < min || amount > max) {
    alert(`Enter an amount between $${min} and $${max}.`);
    return;
  }

  const alreadyPayg = !!(lastBillingSub?.payg_enabled || lastBillingSub?.credit_wallet);
  const action = alreadyPayg ? "top_up" : "enable_payg";

  try {
    const data = await apiFetch("/api/billing", {
      method: "POST",
      body: JSON.stringify({
        action,
        credit_limit_usd: amount,
        auto_recharge: autoRecharge,
        force_topup: alreadyPayg,
      }),
    });

    if (data.url) {
      window.location.href = data.url;
    } else {
      throw new Error("Checkout did not return a URL. Please try again.");
    }
  } catch (err) {
    const box = $("credits-error");
    if (box) {
      box.textContent = err.message || "Failed to start checkout";
      box.classList.remove("hidden");
    } else {
      alert(err.message || "Failed to start checkout");
    }
  }
}

async function handleManageBilling() {
  try {
    const data = await apiFetch("/api/billing", {
      method: "POST",
      body: JSON.stringify({ action: "portal" }),
    });
    if (data.url) {
      window.location.href = data.url;
    }
  } catch (err) {
    alert(err.message || "Failed to open billing portal");
  }
}

async function handleCancelSubscription() {
  if (!confirm("Disable pay-as-you-go? You'll keep access until the end of the current billing period.")) {
    return;
  }
  try {
    const data = await apiFetch("/api/billing", {
      method: "POST",
      body: JSON.stringify({ action: "cancel" }),
    });
    alert(data.message);
    await loadSubscription();
  } catch (err) {
    alert(err.message || "Failed to cancel subscription");
  }
}

async function handleReactivateSubscription() {
  try {
    const data = await apiFetch("/api/billing", {
      method: "POST",
      body: JSON.stringify({ action: "reactivate" }),
    });
    alert(data.message);
    await loadSubscription();
  } catch (err) {
    alert(err.message || "Failed to reactivate subscription");
  }
}

function formatMoneyUsd(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "$0";
  return `$${v.toFixed(v >= 1 ? 2 : 2)}`;
}

function launchPayConfetti(durationMs = 3200) {
  const canvas = document.createElement("canvas");
  canvas.id = "sc-pay-confetti";
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, {
    position: "fixed",
    inset: "0",
    width: "100%",
    height: "100%",
    pointerEvents: "none",
    zIndex: "9999",
  });
  document.body.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const resize = () => {
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  window.addEventListener("resize", resize);
  const colors = ["#0566ff", "#0055df", "#7eb6ff", "#171717", "#f4c542", "#e85d4c"];
  const pieces = Array.from({ length: 140 }, () => ({
    x: Math.random() * window.innerWidth,
    y: -20 - Math.random() * window.innerHeight * 0.4,
    w: 6 + Math.random() * 8,
    h: 8 + Math.random() * 10,
    vx: -2 + Math.random() * 4,
    vy: 2 + Math.random() * 5,
    rot: Math.random() * Math.PI,
    vr: -0.2 + Math.random() * 0.4,
    color: colors[(Math.random() * colors.length) | 0],
  }));
  const started = performance.now();
  let raf = 0;
  const tick = (now) => {
    const t = now - started;
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.05;
      p.rot += p.vr;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    if (t < durationMs) {
      raf = requestAnimationFrame(tick);
    } else {
      window.removeEventListener("resize", resize);
      canvas.remove();
    }
  };
  raf = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", resize);
    canvas.remove();
  };
}

function showPaySuccessCelebration({ creditedUsd = 0 } = {}) {
  launchPayConfetti();
  let modal = document.getElementById("modal-pay-success");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "modal-pay-success";
    modal.className = "dash-modal";
    modal.innerHTML = `
      <div class="dash-modal-card" role="dialog" aria-modal="true" aria-labelledby="pay-success-title">
        <h2 id="pay-success-title">Congratulations!</h2>
        <p id="pay-success-body" class="dash-modal-lead"></p>
        <button type="button" class="btn-brand" id="pay-success-dismiss">Nice</button>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector("#pay-success-dismiss")?.addEventListener("click", () => {
      modal.classList.add("hidden");
    });
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.classList.add("hidden");
    });
  }
  const body = modal.querySelector("#pay-success-body");
  if (body) {
    body.textContent = creditedUsd
      ? `You're officially on pay-as-you-go. ${formatMoneyUsd(creditedUsd)} in credits just landed.`
      : "You're officially on pay-as-you-go. Welcome aboard.";
  }
  modal.classList.remove("hidden");
}

function initBilling() {
  if (!idToken) return;
  // Check URL params for billing success/cancel
  const params = new URLSearchParams(window.location.search);
  if (params.get("billing") === "success") {
    const sessionId = params.get("session_id") || "";
    // Switch to billing panel on next render
    setTimeout(() => {
      const btn = document.querySelector('.dash-topnav-item[data-panel="billing"]');
      if (btn) btn.click();
    }, 500);
    // Webhook fallback: apply credits from Checkout session if Stripe delivery failed
    const celebrate = (data) => {
      showPaySuccessCelebration({
        creditedUsd: Number(data?.credited_usd || 0),
      });
    };
    if (sessionId.startsWith("cs_")) {
      const reconcileOnce = () =>
        apiFetch("/api/billing", {
          method: "POST",
          body: JSON.stringify({ action: "reconcile_checkout", session_id: sessionId }),
        });
      // Retry a few times — covers brief Auth/claims races after Checkout return.
      (async () => {
        let last = null;
        for (let i = 0; i < 4; i++) {
          try {
            last = await reconcileOnce();
            if (last && (last.credited_usd > 0 || last.already || last.credit_balance_usd > 0)) {
              break;
            }
          } catch (err) {
            last = { error: err };
            console.warn("Checkout reconcile attempt", i + 1, err?.message || err);
          }
          await new Promise((r) => setTimeout(r, 400 * (i + 1)));
        }
        if (last && !last.error && (last.credited_usd > 0 || last.already || last.credit_balance_usd > 0)) {
          celebrate(last);
          window.history.replaceState({}, document.title, `${window.location.pathname}#billing`);
        } else {
          alert("Payment is still being confirmed. Your checkout reference has been preserved; refresh to check again. Do not pay twice.");
        }
        await loadSubscription();
      })();
    } else {
      alert("Payment confirmation is missing its checkout reference. Check your credit balance before starting another payment.");
      setTimeout(() => loadSubscription(), 800);
    }
  }
}

function updateStats() {
  $("stat-keys").textContent = keysData.length;
  const totals = usageTotals();
  const cutPct = totals.tin > 0 ? Math.round((totals.saved / totals.tin) * 100) : null;
  $("stat-requests").textContent = formatNum(totals.reqs);
  $("stat-saved").textContent = formatNum(totals.saved);
  const cutEl = $("stat-cut");
  if (cutEl) cutEl.textContent = cutPct == null ? "—" : `${cutPct}%`;
  const inEl = $("stat-in");
  if (inEl) inEl.textContent = `${formatNum(totals.tin)} in`;
  renderAnalytics();
  renderActivationChecklist();
  if (lastBillingSub) renderPaygNudge(lastBillingSub);
}

/**
 * Month totals for KPIs.
 * Prefer account meter (billing ledger / maxed claims) when present; otherwise
 * max(key usage, coding-agent usage) so agent-only traffic still fills KPIs.
 */
function usageTotals() {
  let keyReqs = 0;
  let keySaved = 0;
  let keyTin = 0;
  let keyTout = 0;
  for (const snap of Object.values(usageData || {})) {
    keyReqs += snap.total_requests || 0;
    keySaved += snap.total_tokens_saved || 0;
    keyTin += snap.total_tokens_in || 0;
    keyTout += snap.total_tokens_out || 0;
  }

  let agentReqs = 0;
  let agentSaved = 0;
  let agentTin = 0;
  let agentTout = 0;
  for (const snap of Object.values(codingAgentUsage || {})) {
    agentReqs += snap.requests || 0;
    agentSaved += snap.tokens_saved || 0;
    agentTin += snap.tokens_in || 0;
    agentTout += snap.tokens_out || 0;
  }

  const acctTin = accountUsage?.tokens_in || 0;
  const acctReqs = accountUsage?.requests || 0;
  const acctSaved = accountUsage?.tokens_saved || 0;
  const acctTout = accountUsage?.tokens_out || 0;

  // Prefer account meter whenever it has traffic (matches Billing / PAYG).
  if (acctTin > 0 || acctReqs > 0) {
    return {
      reqs: Math.max(acctReqs, keyReqs, agentReqs),
      saved: Math.max(acctSaved, keySaved, agentSaved),
      tin: Math.max(acctTin, keyTin, agentTin),
      tout: Math.max(acctTout, keyTout, agentTout),
      fromAccount: true,
      keyReqs,
      keyTin,
      keySaved,
      keyTout,
    };
  }

  return {
    reqs: Math.max(keyReqs, agentReqs),
    saved: Math.max(keySaved, agentSaved),
    tin: Math.max(keyTin, agentTin),
    tout: Math.max(keyTout, agentTout),
    fromAccount: false,
    keyReqs,
    keyTin,
    keySaved,
    keyTout,
  };
}

function cutPercent(saved, tin) {
  if (!tin || tin <= 0) return null;
  return Math.round((Number(saved) / Number(tin)) * 100);
}

function setText(id, v) {
  const el = $(id);
  if (el) el.textContent = v;
}

function renderKeysSummary() {
  const totals = usageTotals();
  const cut = cutPercent(totals.saved, totals.tin);
  const n = keysData.length;
  setText("keys-kpi-count", String(n));
  setText("keys-kpi-count-sub", n === 1 ? "active key" : "active keys");
  setText("keys-kpi-input", formatNum(totals.tin));
  setText(
    "keys-kpi-input-sub",
    totals.tin
      ? totals.fromAccount
        ? "this month · all compress traffic"
        : "tokens compressed in"
      : "no traffic yet"
  );
  setText("keys-kpi-saved", formatNum(totals.saved));
  setText(
    "keys-kpi-saved-sub",
    totals.fromAccount ? "this month · billing meter" : "this month"
  );
  setText("keys-kpi-pct", cut == null ? "—" : `${cut}%`);
  setText(
    "keys-kpi-pct-sub",
    totals.tin > 0 ? `${formatNum(totals.saved)} of ${formatNum(totals.tin)}` : "percentage cut"
  );
}

/** KPI cards on API keys panel (full charts on Analytics panel). */
function renderAnalytics() {
  renderKeysSummary();
}

function renderKeys() {
  renderKeysSummary();
  if (!keysData.length) {
    keysGrid.innerHTML = `<div class="dash-empty"><strong>No API keys yet.</strong><br/>Click <em>Create key</em> above to get your <code>sc_live_…</code> key.</div>`;
    return;
  }
  keysGrid.innerHTML = keysData
    .map((k) => {
      const snap = usageData[k.id] || {};
      return `
        <article class="dash-key-card" data-id="${k.id}">
          <div class="dash-key-card-body">
            <h3 class="dash-key-card-name">${escapeHtml(k.name)}</h3>
            <code class="dash-key-card-prefix">${escapeHtml(k.prefix)}…</code>
            <p class="dash-key-card-meta">
              Created ${formatDate(k.created_at)}<br/>
              ${snap.total_requests ? `${snap.total_requests} requests · ${formatNum(snap.total_tokens_saved)} tokens saved` : "No usage yet"}
              ${k.last_used_at ? `<br/>Last used ${formatDate(k.last_used_at)}` : ""}
            </p>
          </div>
          <div class="dash-key-card-actions">
            <button type="button" class="btn-link-muted btn-rename" data-id="${k.id}">Rename</button>
            <button type="button" class="btn-link-muted btn-revoke dash-revoke" data-id="${k.id}">Revoke</button>
          </div>
        </article>`;
    })
    .join("");

  keysGrid.querySelectorAll(".btn-rename").forEach((btn) => {
    btn.addEventListener("click", () => openRename(btn.dataset.id));
  });
  keysGrid.querySelectorAll(".btn-revoke").forEach((btn) => {
    btn.addEventListener("click", () => revokeKey(btn.dataset.id));
  });
}

function renderUsage() {
  if (!keysData.length && !(accountUsage && (accountUsage.tokens_in || accountUsage.requests || accountUsage.tokens_saved))) {
    usageTbody.innerHTML = `<tr><td colspan="7" class="dash-empty">No usage yet.</td></tr>`;
    renderAnalytics();
    return;
  }

  const rows = [];
  // Always show per-key rows when keys exist. Account total only when meter is ahead.
  const totals = usageTotals();
  const keyTin = totals.keyTin || 0;
  const keyReqs = totals.keyReqs || 0;
  const keySaved = totals.keySaved || 0;
  const keyTout = totals.keyTout || 0;
  const acctTin = accountUsage?.tokens_in || 0;
  const acctReqs = accountUsage?.requests || 0;
  const acctSaved = accountUsage?.tokens_saved || 0;
  const acctTout = accountUsage?.tokens_out || 0;

  if (accountUsage && (acctTin > 0 || acctReqs > 0 || acctSaved > 0) && acctTin > keyTin + 500) {
    const cut = cutPercent(acctSaved, acctTin);
    const cutHtml =
      cut == null
        ? `<span class="dash-cut-pill dash-cut-pill--muted">—</span>`
        : `<span class="dash-cut-pill">${cut}%</span>`;
    rows.push(`
        <tr>
          <td><strong>Account total (this month)</strong><br/><span class="dash-empty">billing meter · ${formatNum(keyTin)} attributed to keys</span></td>
          <td>${acctReqs || 0}</td>
          <td>${formatNum(acctTin)}</td>
          <td>${formatNum(acctTout)}</td>
          <td>${formatNum(acctSaved)}</td>
          <td>${cutHtml}</td>
          <td>—</td>
        </tr>`);
  }

  for (const k of keysData) {
    const snap = usageData[k.id] || {};
    const tin = snap.total_tokens_in || 0;
    const saved = snap.total_tokens_saved || 0;
    const reqs = snap.total_requests || 0;
    const cut = cutPercent(saved, tin);
    const cutHtml =
      cut == null
        ? `<span class="dash-cut-pill dash-cut-pill--muted">—</span>`
        : `<span class="dash-cut-pill">${cut}%</span>`;
    rows.push(`
        <tr>
          <td><strong>${escapeHtml(k.name)}</strong><br/><code>${escapeHtml(k.prefix)}…</code></td>
          <td>${reqs}</td>
          <td>${formatNum(tin)}</td>
          <td>${formatNum(snap.total_tokens_out || 0)}</td>
          <td>${formatNum(saved)}</td>
          <td>${cutHtml}</td>
          <td>${formatDate(k.last_used_at)}</td>
        </tr>`);
  }

  // If account meter is ahead of per-key store, show the unallocated gap explicitly.
  if (acctTin > keyTin + 100 || acctReqs > keyReqs) {
    const gapIn = Math.max(0, acctTin - keyTin);
    const gapSaved = Math.max(0, acctSaved - keySaved);
    const gapOut = Math.max(0, acctTout - keyTout);
    const gapReqs = Math.max(0, acctReqs - keyReqs);
    const cut = cutPercent(gapSaved, gapIn);
    const cutHtml =
      cut == null
        ? `<span class="dash-cut-pill dash-cut-pill--muted">—</span>`
        : `<span class="dash-cut-pill">${cut}%</span>`;
    rows.push(`
        <tr>
          <td><strong>Unallocated</strong><br/><span class="dash-empty">metered but not yet in per-key store</span></td>
          <td>${gapReqs}</td>
          <td>${formatNum(gapIn)}</td>
          <td>${formatNum(gapOut)}</td>
          <td>${formatNum(gapSaved)}</td>
          <td>${cutHtml}</td>
          <td>—</td>
        </tr>`);
  }

  if (!rows.length) {
    usageTbody.innerHTML = `<tr><td colspan="7" class="dash-empty">No usage yet.</td></tr>`;
  } else {
    usageTbody.innerHTML = rows.join("");
  }
  renderAnalytics();
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function openRename(keyId) {
  renameKeyId = keyId;
  const key = keysData.find((k) => k.id === keyId);
  $("rename-input").value = key?.name || "";
  show($("modal-rename"));
}

async function confirmRename() {
  if (!renameKeyId) return;
  const name = $("rename-input").value.trim();
  if (!name) return;
  try {
    await apiFetch(`/api/keys/${renameKeyId}`, { method: "PATCH", body: JSON.stringify({ name }) });
    hide($("modal-rename"));
    renameKeyId = null;
    await loadKeys();
  } catch (err) {
    alert(err.message);
  }
}

async function revokeKey(keyId) {
  const key = keysData.find((k) => k.id === keyId);
  if (!confirm(`Revoke "${key?.name}"? This cannot be undone.`)) return;
  try {
    const data = await apiFetch(`/api/keys/${encodeURIComponent(keyId)}`, { method: "DELETE" });
    if (!data || data.revoked !== true) {
      throw new Error(data?.detail || "Revoke failed — key was not removed");
    }
    keysData = keysData.filter((k) => k.id !== keyId);
    delete usageData[keyId];
    renderKeys();
    renderUsage();
    updateStats();
    await loadKeys();
  } catch (err) {
    alert(err.message);
  }
}

async function createKey() {
  const name = $("key-name").value.trim() || "Production";
  try {
    const data = await apiFetch("/api/keys", { method: "POST", body: JSON.stringify({ name }) });
    hide($("modal-create"));
    $("key-name").value = "";
    $("secret-value").textContent = data.secret;
    lastCreatedSecret = data.secret;
    saveSecret(data.secret);
    modalSnippetTab = "python";
    document.querySelectorAll("#modal-secret .dash-snippet-tab").forEach((b, i) => {
      b.classList.toggle("active", i === 0);
    });
    renderSnippet("modal");
    show($("modal-secret"));
    if (data.key) {
      keysData = [data.key, ...keysData.filter((k) => k.id !== data.key.id)];
      usageData[data.key.id] = usageData[data.key.id] || {
        total_requests: 0,
        total_tokens_in: 0,
        total_tokens_out: 0,
        total_tokens_saved: 0,
      };
      renderKeys();
      renderUsage();
      updateStats();
    }
    await loadKeys();
  } catch (err) {
    alert(err.message);
  }
}

function requestedDashboardPanel() {
  const url = new URL(window.location.href);
  if (["success", "cancel"].includes(url.searchParams.get("billing"))) return "billing";
  const panel = (url.hash.slice(1) || url.searchParams.get("panel") || "").trim().toLowerCase();
  return ["keys", "analytics", "billing", "agents"].includes(panel) ? panel : "";
}

function openDashboardPanel(panel, { updateUrl = true } = {}) {
  if (!["keys", "analytics", "billing", "agents"].includes(panel)) return false;
  const btn = document.querySelector(`.dash-topnav-item[data-panel="${panel}"]`);
  if (!btn) return false;
  document.querySelectorAll(".dash-topnav-item[data-panel]").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  document.querySelectorAll("[id^='panel-']").forEach((p) => p.classList.add("hidden"));
  const panelEl = $(`panel-${panel}`);
  if (panelEl) panelEl.classList.remove("hidden");

  if (panel === "billing") {
    loadSubscription();
    const track = document.querySelector("#panel-billing .dash-billing-usage-track");
    if (track) paintBillingUsageMeter(track);
  }
  if (panel === "keys") {
    requestAnimationFrame(() => renderKeysSummary());
  }
  if (panel === "analytics") {
    const user = currentUser;
    const boot = () =>
      window.SCDashboardAnalytics?.show({
        getIdToken: async () => {
          if (idToken && String(idToken).startsWith("dev:")) return idToken;
          if (user?.getIdToken) return getUserToken(user);
          if (idToken) return idToken;
          throw new Error("Not signed in");
        },
      });
    requestAnimationFrame(() => requestAnimationFrame(boot));
  }

  if (updateUrl && window.history?.replaceState) {
    const url = new URL(window.location.href);
    url.hash = "";
    if (panel === "keys") url.searchParams.delete("panel");
    else url.searchParams.set("panel", panel);
    const next = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, "", next || "/dashboard");
  }
  return true;
}

function initPanels() {
  window.addEventListener("hashchange", () => {
    if (idToken) openDashboardPanel(requestedDashboardPanel() || "keys", { updateUrl: false });
  });
  window.addEventListener("focus", () => {
    if (idToken) loadSubscription();
  });
  document.querySelectorAll(".dash-topnav-item[data-panel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openDashboardPanel(btn.dataset.panel);
    });
  });
  $("btn-refresh-analytics")?.addEventListener("click", () => {
    const user = currentUser;
    window.SCDashboardAnalytics?.show({
      force: true,
      getIdToken: async () => {
        if (idToken && String(idToken).startsWith("dev:")) return idToken;
        if (user?.getIdToken) return getUserToken(user);
        if (idToken) return idToken;
        throw new Error("Not signed in");
      },
    });
  });
}

function initModals() {
  const modalEls = ["btn-create-key","btn-cancel-create","btn-confirm-create","btn-close-secret","btn-copy-secret","btn-cancel-rename","btn-confirm-rename"];
  for (const id of modalEls) {
    if (!$("modal-"+id) && id.startsWith("modal-")) continue;
    if (!$(id)) console.warn("Dashboard: missing element #"+id);
  }
  $("btn-create-key")?.addEventListener("click", () => show($("modal-create")));
  $("btn-cancel-create")?.addEventListener("click", () => hide($("modal-create")));
  $("btn-confirm-create")?.addEventListener("click", createKey);
  $("btn-close-secret")?.addEventListener("click", () => hide($("modal-secret")));
  $("btn-copy-secret")?.addEventListener("click", async () => {
    await navigator.clipboard.writeText($("secret-value").textContent);
    $("btn-copy-secret").textContent = "Copied!";
    setTimeout(() => ($("btn-copy-secret").textContent = "Copy key"), 2000);
  });
  $("btn-cancel-rename")?.addEventListener("click", () => hide($("modal-rename")));
  $("btn-confirm-rename")?.addEventListener("click", confirmRename);
  $("btn-test-key")?.addEventListener("click", sendTestRequest);
  initPasswordControls();

  const refreshAgents = async () => {
    try {
      await loadKeysFresh(3);
    } catch (err) {
      setError(err.message || "Failed to refresh agent stats");
    }
  };
  $("btn-test-proxy")?.addEventListener("click", refreshAgents);
  $("btn-refresh-agents")?.addEventListener("click", refreshAgents);
}

function userHasPasswordProvider(user) {
  return Boolean(
    user?.providerData?.some((p) => p?.providerId === "password")
  );
}

function setPasswordModalError(msg) {
  const err = $("password-error");
  const ok = $("password-ok");
  if (ok) {
    ok.textContent = "";
    hide(ok);
  }
  if (!err) return;
  if (!msg) {
    err.textContent = "";
    hide(err);
    return;
  }
  err.textContent = msg;
  show(err);
}

function setPasswordModalOk(msg) {
  const err = $("password-error");
  const ok = $("password-ok");
  if (err) {
    err.textContent = "";
    hide(err);
  }
  if (!ok) return;
  ok.textContent = msg || "";
  if (msg) show(ok);
  else hide(ok);
}

function openPasswordModal() {
  const user = auth?.currentUser || currentUser;
  if (!user) {
    setError("Sign in to change your password.");
    return;
  }
  // Google-only accounts have no SuperCompress password — do not open the modal.
  if (!userHasPasswordProvider(user)) {
    hide($("modal-password"));
    return;
  }
  const title = $("password-modal-title");
  const lead = $("password-modal-lead");
  setPasswordModalError("");
  setPasswordModalOk("");
  if (title) title.textContent = "Change password";
  if (lead) {
    lead.textContent = `We’ll email a secure link to ${user.email || "your inbox"} so you can set a new password.`;
  }
  const btn = $("btn-confirm-password");
  if (btn) {
    btn.disabled = false;
    btn.textContent = "Email me a password link";
  }
  show($("modal-password"));
}

async function confirmPasswordChange() {
  const user = auth?.currentUser || currentUser;
  if (!user?.email || !userHasPasswordProvider(user)) {
    hide($("modal-password"));
    return;
  }
  const btn = $("btn-confirm-password");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Sending…";
  }
  setPasswordModalError("");
  setPasswordModalOk("");
  try {
    await requestBrandedPasswordReset(user.email, { intent: "change" });
    setPasswordModalOk(`Check ${user.email} for a SuperCompress password link (inbox + spam).`);
  } catch (err) {
    setPasswordModalError(err?.message || "Could not send password email.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Email me a password link";
    }
  }
}

async function requestBrandedPasswordReset(email, { intent = "reset" } = {}) {
  const clean = String(email || "").trim();
  if (!clean) throw new Error("Enter your email to receive a password reset link.");
  // Prefer hosted API even before detectApiMode settles (forgot-password is pre-login).
  if (apiMode === "local" && !isHostedSite()) {
    throw new Error("Password reset needs the hosted API. Open https://www.supercompress.dev/dashboard");
  }
  const headers = { "Content-Type": "application/json" };
  if (idToken) headers.Authorization = `Bearer ${idToken}`;
  const res = await fetch(`${API_BASE}/api/account?op=password-reset`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: clean, intent }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || res.statusText || "Could not send reset email.");
  return data;
}

async function sendAccountPasswordReset() {
  const user = auth?.currentUser || currentUser;
  if (!user || !userHasPasswordProvider(user)) {
    hide($("modal-password"));
    return;
  }
  const email = user?.email || String($("auth-email")?.value || "").trim();
  if (!email) {
    setPasswordModalError("Add your account email, then try again.");
    setError("Enter your email to receive a password reset link.");
    return;
  }
  try {
    await requestBrandedPasswordReset(email);
    setPasswordModalOk(`Reset link sent to ${email}. Check inbox (and spam) — it’s from SuperCompress.`);
    setError("");
  } catch (err) {
    setPasswordModalError(err?.message || "Could not send reset email.");
  }
}

function initPasswordControls() {
  $("dash-change-password")?.addEventListener("click", (e) => {
    e.preventDefault();
    $("dash-profile")?.classList.remove("is-open");
    $("dash-profile-btn")?.setAttribute("aria-expanded", "false");
    const user = auth?.currentUser || currentUser;
    if (!userHasPasswordProvider(user)) return;
    openPasswordModal();
  });
  $("btn-cancel-password")?.addEventListener("click", () => hide($("modal-password")));
  $("btn-confirm-password")?.addEventListener("click", () => {
    void confirmPasswordChange();
  });
  // Password reset only for email/password accounts (no CTA for Google-only).
  $("btn-send-password-reset")?.addEventListener("click", () => {
    void sendAccountPasswordReset();
  });
  $("btn-forgot-password")?.addEventListener("click", async () => {
    const email = String($("auth-email")?.value || "").trim();
    if (!email) {
      setError("Enter your email above, then click Forgot password.");
      return;
    }
    try {
      const data = await requestBrandedPasswordReset(email);
      setError("");
      const msg = $("auth-error");
      if (msg) {
        msg.textContent =
          data?.detail ||
          `If that email has a password login, we sent a reset link. Google-only accounts use Continue with Google.`;
        msg.style.color = "#166534";
        show(msg);
        setTimeout(() => {
          msg.style.color = "";
          hide(msg);
        }, 9000);
      }
    } catch (err) {
      setError(err?.message || "Could not send reset email.");
    }
  });

  const profileRoot = $("dash-profile");
  const profileBtn = $("dash-profile-btn");
  if (profileRoot && profileBtn) {
    profileBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const open = !profileRoot.classList.contains("is-open");
      profileRoot.classList.toggle("is-open", open);
      profileBtn.setAttribute("aria-expanded", open ? "true" : "false");
    });
    document.addEventListener("click", (e) => {
      if (!profileRoot.classList.contains("is-open")) return;
      if (profileRoot.contains(e.target)) return;
      profileRoot.classList.remove("is-open");
      profileBtn.setAttribute("aria-expanded", "false");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      profileRoot.classList.remove("is-open");
      profileBtn.setAttribute("aria-expanded", "false");
    });
  }
}

function initDevAuth(message) {
  hide($("firebase-auth-area"));
  show($("dev-auth-area"));
  const sub = $("dev-auth-area")?.querySelector(".dash-auth-sub");
  if (sub && message) sub.textContent = message;

  const saved = loadSession();
  if (saved?.mode === "dev" && saved.idToken && saved.email) {
    idToken = saved.idToken;
    currentUser = { email: saved.email, displayName: saved.displayName || saved.email.split("@")[0] };
    showDashboard(currentUser);
    return;
  }

  if (!authResolved) {
    authResolved = true;
    showAuth();
  }

  $("dev-auth-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const email = $("dev-email").value.trim();
    if (!email) return;
    const uid = email.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 32);
    idToken = `dev:${uid}:${email}`;
    currentUser = { email, displayName: email.split("@")[0] };
    saveSession({
      mode: "dev",
      idToken,
      email,
      displayName: currentUser.displayName,
    });
    showDashboard(currentUser);
  });

  $("dash-signout").addEventListener("click", () => {
    idToken = null;
    currentUser = null;
    clearKeysCache();
    clearSession();
    showAuth();
  });
}

async function initFirebaseAuth() {
  hide($("dev-auth-area"));
  show($("firebase-auth-area"));

  cfg = normalizeFirebaseConfig(cfg);
  const app = initializeApp(cfg);
  auth = getAuth(app);
  await setPersistence(auth, browserLocalPersistence);

  // Stash early so a Google redirect that drops ?oauth=… still completes DCR.
  oauthAuthorizeFromUrl();

  const provider = new GoogleAuthProvider();
  // Account picker is fine for normal dashboard login; during MCP authorize it
  // forces a second Google prompt even when the browser already has a session.
  if (!oauthAuthorizeFromUrl()) {
    provider.setCustomParameters({ prompt: "select_account" });
  }

  try {
    const redirectResult = await getRedirectResult(auth);
    if (redirectResult?.user) {
      const isNewUser = Boolean(getAdditionalUserInfo(redirectResult)?.isNewUser);
      await enterDashboard(redirectResult.user, { isNewUser });
    }
  } catch (err) {
    setError(friendlyAuthError(err));
  }

  let authTab = "signup";
  const setAuthTab = (nextTab) => {
    authTab = nextTab === "signin" ? "signin" : "signup";
    document.querySelectorAll(".dash-auth-tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.tab === authTab);
    });
    const submit = $("auth-submit");
    if (submit) submit.textContent = authTab === "signup" ? "Create account" : "Log in";
    const pw = $("auth-password");
    if (pw) pw.autocomplete = authTab === "signup" ? "new-password" : "current-password";
    const forgot = $("btn-forgot-password");
    if (forgot) {
      if (authTab === "signin") show(forgot);
      else hide(forgot);
    }
    // Default dashboard auth copy (plugin OAuth / device-link use applyConnectAuthCopy)
    if (!connectCodeFromUrl() && !oauthAuthorizeFromUrl()) {
      const title = $("auth-title");
      const subtitle = $("auth-subtitle");
      const label = document.querySelector(".dash-auth-card .dash-section-label");
      if (label) label.textContent = authTab === "signup" ? "7-day free trial" : "Welcome back";
      if (title) {
        title.textContent = authTab === "signup" ? "Get your API key" : "Log in";
      }
      if (subtitle) {
        subtitle.textContent =
          authTab === "signup"
            ? "7-day free trial, then $10/mo. Card required, cancel anytime. Google sign-up takes one click."
            : "Sign in to manage API keys, usage, and billing.";
      }
      document.querySelectorAll(".dash-auth-tab").forEach((t) => {
        t.setAttribute("aria-selected", t.dataset.tab === authTab ? "true" : "false");
      });
    }
  };

  function applyConnectAuthCopy() {
    const oauth = oauthAuthorizeFromUrl();
    const code = connectCodeFromUrl();
    if (!oauth && !code) return;
    const title = $("auth-title");
    const subtitle = $("auth-subtitle");
    const label = document.querySelector(".dash-auth-card .dash-section-label");
    if (oauth) {
      if (label) label.textContent = "Authorize MCP";
      if (title) title.textContent = "Connect SuperCompress";
      if (subtitle) {
        subtitle.textContent =
          "Sign in with Google to authorize this MCP client. We’ll keep required evidence compression metered to your account.";
      }
      return;
    }
    if (label) label.textContent = "Coding agent plugin";
    if (title) title.textContent = "Link your coding agent";
    if (subtitle) {
      subtitle.textContent =
        "Sign in once — we create an API key and finish the CLI/MCP connect automatically.";
    }
  }

  document.querySelectorAll(".dash-auth-tab").forEach((tab) => {
    tab.addEventListener("click", () => setAuthTab(tab.dataset.tab));
  });

  const authParams = new URLSearchParams(window.location.search);
  applyConnectAuthCopy();
  const wantLogin =
    authParams.get("login") === "1" ||
    authParams.get("login") === "true" ||
    authParams.get("mode") === "login" ||
    authParams.get("mode") === "signin";
  const wantSignup =
    authParams.get("signup") === "1" ||
    authParams.get("signup") === "true" ||
    authParams.get("mode") === "signup";
  // Default to signup — login only when explicitly requested (or plugin connect).
  if (wantLogin && !wantSignup && !connectCodeFromUrl() && !oauthAuthorizeFromUrl()) {
    setAuthTab("signin");
  } else {
    setAuthTab("signup");
  }

  $("btn-google").addEventListener("click", async () => {
    const button = $("btn-google");
    if (button.disabled) return;
    button.disabled = true;
    setError("");
    const pendingOauth = oauthAuthorizeFromUrl();
    if (pendingOauth) stashOauthAuthorize(pendingOauth);
    try {
      const result = await signInWithGoogleResilient(auth, provider);
      if (result?.user) {
        const isNewUser = Boolean(getAdditionalUserInfo(result)?.isNewUser);
        await enterDashboard(result.user, { isNewUser });
      }
      // null result ⇒ redirected; page will resume via getRedirectResult
    } catch (err) {
      if (pendingOauth) stashOauthAuthorize(pendingOauth);
      setError(friendlyAuthError(err, { intent: "google" }));
    } finally {
      button.disabled = false;
    }
  });

  $("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    setError("");
    const email = $("auth-email").value.trim();
    const password = $("auth-password").value;
    try {
      let result;
      let isNewUser = false;
      if (authTab === "signup") {
        result = await createUserWithEmailAndPassword(auth, email, password);
        isNewUser = true;
      } else {
        result = await signInWithEmailAndPassword(auth, email, password);
      }
      if (result?.user) await enterDashboard(result.user, { isNewUser });
    } catch (err) {
      setError(friendlyAuthError(err, { intent: authTab === "signup" ? "signup" : "signin" }));
    }
  });

  onAuthStateChanged(auth, async (user) => {
    authResolved = true;
    if (user) {
      try {
        // Returning sessions: server still welcomes if account is <24h and not yet emailed.
        await enterDashboard(user, { isNewUser: false });
      } catch (err) {
        console.error("Firebase token acquisition failed", err);
        idToken = null;
        currentUser = null;
        clearKeysCache();
        clearSession();
        await signOut(auth).catch(() => {});
        showAuth();
        setError(friendlyAuthError(err));
      }
    } else {
      idToken = null;
      currentUser = null;
      clearKeysCache();
      clearSession();
      showAuth();
    }
  });

  const signOutBtn = $("dash-signout");
  if (signOutBtn) {
    signOutBtn.addEventListener("click", async () => {
      clearKeysCache();
      clearSession();
      if (auth) await signOut(auth);
      else {
        idToken = null;
        currentUser = null;
        showAuth();
      }
    });
  }
}

function firebaseConfigReady(source) {
  const normalized = normalizeFirebaseConfig(source);
  return Boolean(normalized.apiKey && normalized.projectId && normalized.authDomain);
}

async function loadFirebaseConfig() {
  cfg = normalizeFirebaseConfig(cfg);
  if (firebaseConfigReady(cfg)) return true;

  try {
    const base = apiBaseUrl();
    const res = await fetch(`${base}/api/firebase-config`, { cache: "no-store" });
    if (res.ok) {
      const remote = normalizeFirebaseConfig(await res.json());
      if (firebaseConfigReady(remote)) {
        cfg = remote;
        return true;
      }
    }
  } catch (_) {
    /* fall back to baked config */
  }
  cfg = normalizeFirebaseConfig(cfg);
  return firebaseConfigReady(cfg);
}

async function loadAuthStatus() {
  try {
    const res = await fetch(`${apiBaseUrl()}/api/auth-status`, { cache: "no-store" });
    if (res.ok) return await res.json();
  } catch (_) {
    /* ignore */
  }
  return null;
}

async function init() {
  initPanels();
  initModals();
  initSnippetTabs();
  initCreditsModal();
  window.addEventListener("resize", () => {
    const track = document.querySelector("#panel-billing .dash-billing-usage-track");
    if (track && !document.getElementById("panel-billing")?.classList.contains("hidden")) {
      paintBillingUsageMeter(track);
    }
  });
  show(viewAuth);
  setError("");
  hide(viewDash);
  hide($("dash-profile"));
  await detectApiMode();
  const firebaseReady = await loadFirebaseConfig();
  if (firebaseReady) {
    try {
      await initFirebaseAuth();
    } catch (err) {
      console.error("Firebase auth init failed", err);
      initDevAuth("Firebase sign-in failed to initialize. The Firebase project config is invalid or blocked by the browser. Check FIREBASE_* on Vercel, then redeploy.");
    }
    return;
  }

  const status = await loadAuthStatus();
  const devAllowed = status?.sc_auth_dev === true;
  const hint = status?.note
    ? `${status.note} Add FIREBASE_* env vars on Vercel and redeploy to enable Google sign-in.`
    : "Firebase client config missing. Add FIREBASE_* env vars on Vercel, redeploy, then refresh.";

  if (devAllowed) {
    initDevAuth("Firebase client config is not available yet. Dev mode is enabled — enter any email to continue, or configure FIREBASE_* on Vercel and redeploy.");
  } else {
    initDevAuth(hint);
  }
}

init();

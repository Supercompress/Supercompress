/**
 * Transactional billing ledger — source of truth for monthly usage + prepaid balance.
 *
 * Auth custom claims (`sc_usage`, `sc_credit_balance_usd`) are mirrored after
 * commit for dashboard/compat reads. When Firestore is skipped, claims are the
 * live wallet — writers must go through `patchUserClaims` (live merge + write_id).
 * That shrinks lost-update windows; it is not a true compare-and-swap ledger.
 *
 * Firestore:
 *   billing/{uid}                    — monthly usage + wallet balance
 *   billing_credits/{creditKey}      — permanent Stripe session / PI idempotency
 *   billing_usage/{uid}:{requestId}  — per-request usage burn + compress response replay
 *   billing_bonus/{uid}:first_pay    — one-time first-pay bonus create-once
 */
const crypto = require("crypto");
const { initFirebaseAdmin } = require("./auth");
const { bumpPackedDays, dayKey } = require("./usage-days");
const { applyGatewaySpend, isGatewayUid, readGatewayRecord, withGatewaySpend } = require("./gateway-spend");
const {
  FREE_TOKENS_PER_MONTH,
  USD_PER_MILLION,
  billableTokens,
  freeAllowance,
  roundUsd,
  normalizeCreditLimitUsd,
  DEFAULT_CREDIT_LIMIT_USD,
  isComped,
  isLegacyMetered,
  isCreditWallet,
  isPaygEnabled,
} = require("./stripe");

const MICROS_PER_USD = 1_000_000;

let _admin = null;
let _db = null;
function admin() {
  if (!_admin) _admin = require("firebase-admin");
  return _admin;
}
function db() {
  if (!_db) {
    initFirebaseAdmin();
    _db = admin().firestore();
  }
  return _db;
}

function monthKey(d = new Date()) {
  return d.toISOString().slice(0, 7);
}

function usdToMicros(usd) {
  return Math.round(Number(usd || 0) * MICROS_PER_USD);
}

function microsToUsd(micros) {
  return Math.round(Number(micros || 0)) / MICROS_PER_USD;
}

/** Integer micro-USD for a token count at $0.10 / 1M (no per-request $0 rounding). */
function tokensToMicros(tokenCount) {
  return Math.ceil(Number(tokenCount || 0) * USD_PER_MILLION);
}

function billingError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  if (Number.isFinite(Number(extra.status))) {
    err.status = Number(extra.status);
  } else if (code === "billing_unavailable") {
    err.status = 503;
  } else if (code === "idempotency_conflict") {
    err.status = 409;
  } else {
    err.status = 402;
  }
  err.paywall = code !== "billing_unavailable" && code !== "idempotency_conflict";
  Object.assign(err, extra);
  return err;
}

/**
 * SHA-256 fingerprint of billing-relevant compress request fields.
 * Used to bind Idempotency-Key / request_id to a specific payload.
 */
function computeCompressFingerprint(body = {}) {
  const crypto = require("crypto");
  const mode = String(body.mode || "compiler");
  const normalized = JSON.stringify({
    context: String(body.context || ""),
    query: String(body.query || "").trim() ? String(body.query) : "",
    mode,
    budget_ratio: mode === "fixed" ? Number(body.budget_ratio ?? 0.35) : 0.35,
    ccr: body.ccr === true || body.ccr === "true",
    cache_prefix: body.cache_prefix === true || body.cache_prefix === "true",
  });
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

/**
 * Decide whether an existing billing_usage row is a safe replay.
 * Throws idempotency_conflict (409) when the key is reused with a different payload.
 */
function fingerprintsMatch(prevFp, fp) {
  const a = String(prevFp || "").trim();
  const b = String(fp || "").trim();
  if (!a || !b) return false;
  if (a === b) return true;
  // Legacy Auth claims rows stored only the first 16 hex chars.
  if (a.length <= 16 && b.startsWith(a)) return true;
  if (b.length <= 16 && a.startsWith(b)) return true;
  return false;
}

function assertUsageIdempotencyMatch(prev, { fingerprint, tokensIn, tokensOut, tokensSaved }) {
  if (!prev || typeof prev !== "object") return;
  const prevFp = String(prev.fingerprint || "").trim();
  const fp = String(fingerprint || "").trim();
  if (fp) {
    if (prevFp && !fingerprintsMatch(prevFp, fp)) {
      throw billingError(
        "idempotency_conflict",
        "Idempotency-Key reused with a different request payload",
        { status: 409 }
      );
    }
    if (!prevFp) {
      // Legacy rows (pre-fingerprint): require identical billing token tuple.
      const same =
        Number(prev.tokens_in || 0) === Number(tokensIn || 0) &&
        Number(prev.tokens_out || 0) === Number(tokensOut || 0) &&
        Number(prev.tokens_saved || 0) === Number(tokensSaved || 0);
      if (!same) {
        throw billingError(
          "idempotency_conflict",
          "Idempotency-Key reused with a different request payload",
          { status: 409 }
        );
      }
    }
  }
}

function emptyLedger(claims = {}) {
  const month = monthKey();
  const claimUsage = claims.sc_usage?.month === month ? claims.sc_usage : {};
  return {
    month,
    tokens_in: Number(claimUsage.tokens_in || 0),
    tokens_out: Number(claimUsage.tokens_out || 0),
    tokens_saved: Number(claimUsage.tokens_saved || 0),
    requests: Number(claimUsage.requests || 0),
    tokens_reported: Number(claimUsage.tokens_reported || 0),
    credit_balance_micros: usdToMicros(claims.sc_credit_balance_usd || 0),
    credit_limit_usd: normalizeCreditLimitUsd(
      claims.sc_credit_limit_usd,
      DEFAULT_CREDIT_LIMIT_USD
    ),
    auto_recharge: Boolean(claims.sc_auto_recharge),
    auto_recharge_cycle: Number(claims.sc_auto_recharge_cycle || 0) || 0,
    customer_id: claims.sc_customer_id || null,
    // Display-only recent keys; idempotency is billing_credits/{id}
    credited_keys: Array.isArray(claims.sc_credited_sessions)
      ? claims.sc_credited_sessions.slice(-40)
      : [],
    updated_at: new Date().toISOString(),
  };
}

function normalizeLedger(raw, claims = {}) {
  const base = emptyLedger(claims);
  if (!raw || typeof raw !== "object") return base;
  const month = monthKey();
  if (raw.month && raw.month !== month) {
    return {
      ...base,
      credit_balance_micros:
        raw.credit_balance_micros != null
          ? Number(raw.credit_balance_micros)
          : base.credit_balance_micros,
      credit_limit_usd:
        raw.credit_limit_usd != null
          ? normalizeCreditLimitUsd(raw.credit_limit_usd)
          : base.credit_limit_usd,
      auto_recharge: raw.auto_recharge != null ? Boolean(raw.auto_recharge) : base.auto_recharge,
      auto_recharge_cycle: Math.max(
        Number(raw.auto_recharge_cycle || 0) || 0,
        Number(claims.sc_auto_recharge_cycle || 0) || 0
      ),
      customer_id: raw.customer_id || base.customer_id,
      credited_keys: Array.isArray(raw.credited_keys) ? raw.credited_keys.slice(-40) : base.credited_keys,
    };
  }
  return {
    month,
    tokens_in: Number(raw.tokens_in || 0),
    tokens_out: Number(raw.tokens_out || 0),
    tokens_saved: Number(raw.tokens_saved || 0),
    requests: Number(raw.requests || 0),
    tokens_reported: Number(raw.tokens_reported || 0),
    credit_balance_micros:
      raw.credit_balance_micros != null
        ? Number(raw.credit_balance_micros)
        : usdToMicros(claims.sc_credit_balance_usd || 0),
    credit_limit_usd: normalizeCreditLimitUsd(
      raw.credit_limit_usd ?? claims.sc_credit_limit_usd,
      DEFAULT_CREDIT_LIMIT_USD
    ),
    auto_recharge:
      raw.auto_recharge != null ? Boolean(raw.auto_recharge) : Boolean(claims.sc_auto_recharge),
    auto_recharge_cycle: Math.max(
      Number(raw.auto_recharge_cycle || 0) || 0,
      Number(claims.sc_auto_recharge_cycle || 0) || 0
    ),
    customer_id: raw.customer_id || claims.sc_customer_id || null,
    credited_keys: Array.isArray(raw.credited_keys)
      ? raw.credited_keys.slice(-40)
      : base.credited_keys,
    updated_at: raw.updated_at || new Date().toISOString(),
  };
}

/**
 * Pure gate used inside the Firestore transaction (and unit tests).
 * Rejects free-quota overshoot and wallet burns that exceed balance (no clamp-to-zero).
 */
function planUsageBurn(ledger, { tokensIn, tokensOut, tokensSaved, claims = {} }) {
  const prevTokensIn = Number(ledger.tokens_in || 0);
  const addIn = Math.max(0, Number(tokensIn) || 0);
  const addOut = Math.max(0, Number(tokensOut) || 0);
  const addSaved = Math.max(0, Number(tokensSaved) || 0);
  const nextTokensIn = prevTokensIn + addIn;

  const comped = isComped(claims);
  const legacy = isLegacyMetered(claims);
  const wallet =
    !comped &&
    (isCreditWallet(claims) ||
      (isPaygEnabled(claims.sc_plan) && !legacy));

  if (!comped && !legacy && !wallet) {
    const freeCap = freeAllowance(claims);
    if (prevTokensIn >= freeCap || nextTokensIn > freeCap) {
      const { requiresProTrial, isProActive } = require("./pro-plan");
      const needsTrial = requiresProTrial(claims);
      const pro = isProActive(claims);
      const message = needsTrial
        ? "Start your 7-day free trial of SuperCompress Pro to compress: https://www.supercompress.dev/dashboard#billing"
        : pro
          ? `Pro's ${freeCap.toLocaleString()} included tokens are used for this month. Add credits to keep going.`
          : `Free ${freeCap.toLocaleString()} token allowance exhausted this month.`;
      // Same code as before so existing CLI/MCP paywall handling keeps working.
      throw billingError(
        "free_quota_exhausted",
        message,
        {
          payload: {
            ok: false,
            ...(needsTrial || pro ? { detail: message } : {}),
            paywall: true,
            code: "free_quota_exhausted",
            reason: needsTrial ? "trial_required" : pro ? "pro_included_used" : "free_used",
            tokens_used: prevTokensIn,
            free_tokens: freeCap,
            upgrade_url: "https://www.supercompress.dev/dashboard#billing",
          },
        }
      );
    }
  }

  let burned_micros = 0;
  let nextBalance = Number(ledger.credit_balance_micros || 0);
  if (wallet) {
    const prevBillable = billableTokens(prevTokensIn, claims);
    const newBillable = billableTokens(nextTokensIn, claims);
    // Cumulative ceil so fractional micro-USD amortizes across requests
    // instead of ceil(delta * price) over-charging every tiny burn.
    burned_micros = Math.max(0, tokensToMicros(newBillable) - tokensToMicros(prevBillable));
    if (burned_micros > nextBalance) {
      throw billingError(
        "credits_exhausted",
        "Prepaid balance is insufficient for this compression.",
        {
          payload: {
            ok: false,
            paywall: true,
            code: "credits_exhausted",
            credit_balance_usd: roundUsd(microsToUsd(nextBalance)),
            required_usd: roundUsd(microsToUsd(burned_micros)),
            upgrade_url: "https://www.supercompress.dev/dashboard#billing",
          },
        }
      );
    }
    nextBalance -= burned_micros;
  }

  return {
    burned_micros,
    ledger: {
      ...ledger,
      tokens_in: nextTokensIn,
      tokens_out: Number(ledger.tokens_out || 0) + addOut,
      tokens_saved: Number(ledger.tokens_saved || 0) + addSaved,
      requests: Number(ledger.requests || 0) + 1,
      credit_balance_micros: nextBalance,
      updated_at: new Date().toISOString(),
    },
  };
}

function isFirestoreBackendDown(err) {
  if (!err) return false;
  const code = err.code;
  if (code === 7 || code === "7" || code === "SERVICE_DISABLED" || code === "timeout") return true;
  const msg = String(err.message || err || "");
  return /SERVICE_DISABLED|Cloud Firestore API has not been used|firestore\.googleapis\.com|PERMISSION_DENIED: Cloud Firestore|firestore txn timed out|firestore_skipped/i.test(
    msg
  );
}

/** Once Firestore is known-down in this isolate, skip it so claims fallback can run. */
let firestoreLedgerDown = false;

function markFirestoreDown(err) {
  if (isFirestoreBackendDown(err)) firestoreLedgerDown = true;
}

function firestoreUnavailableError() {
  const err = new Error("firestore_skipped");
  err.code = "SERVICE_DISABLED";
  return err;
}

async function withFirestoreTimeout(work, timeoutMs = 1200) {
  if (firestoreLedgerDown) throw firestoreUnavailableError();
  let timer;
  try {
    return await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error("firestore txn timed out");
          err.code = "timeout";
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function loadLedger(uid, claims = {}) {
  if (!uid) {
    throw billingError("billing_unavailable", "Billing ledger unavailable");
  }
  const { skipFirestore } = require("./firebase-off");
  if (skipFirestore()) return normalizeLedger(null, claims);
  if (!initFirebaseAdmin()) {
    throw billingError("billing_unavailable", "Billing ledger unavailable");
  }
  try {
    const snap = await withFirestoreTimeout(
      () => db().collection("billing").doc(uid).get(),
      1200
    );
    return normalizeLedger(snap.exists ? snap.data() : null, claims);
  } catch (err) {
    if (err.code === "billing_unavailable") throw err;
    markFirestoreDown(err);
    console.warn("billing-ledger load failed — using Auth claims:", err.message || err);
    return normalizeLedger(null, claims);
  }
}

/** Fresh Auth claims win over stale request-scoped claims (no last-writer clobber). */
function mergeLiveClaims(freshCustomClaims, staleClaims = {}) {
  return { ...(staleClaims || {}), ...(freshCustomClaims || {}) };
}

const AUTH_CLAIMS_MAX_BYTES = 1000;

function claimsByteLength(claims) {
  return Buffer.byteLength(JSON.stringify(claims || {}));
}

function compactRecentBillingRow(r) {
  return {
    i: claimsRequestId(r?.i),
    f: r?.f ? String(r.f).slice(0, 16) : null,
    tin: Number(r?.tin) || 0,
    tout: Number(r?.tout) || 0,
    ts: Number(r?.ts) || 0,
    b: Number(r?.b) || 0,
    t: Number(r?.t) || 0,
  };
}

/** A credit top-up turns PAYG on; keep an existing paid plan, otherwise "payg". */
function paidPlanOrPayg(plan) {
  return ["payg", "starter", "pro", "business"].includes(plan) ? plan : "payg";
}

/** Firebase custom claims cap at 1000 bytes — drop bulky non-ledger fields to fit.
 * Never delete sc_recent_billing entirely (idempotency watermarks). Never delete
 * sc_power_mail, sc_welcome, sc_wk, sc_unsub, sc_ku, or sc_write_id.
 *
 * Never delete sc_key_ids. Dropping the index orphans live sck_* Auth users
 * (still valid via direct lookup) while list/count under-reports → plan-cap bypass.
 * Prefer trimming usage/recent_billing first; emergencyFitCustomClaims runs if still over. */
function fitCustomClaims(claims) {
  const next = { ...(claims || {}) };
  const steps = [
    () => {
      if (next.sc_usage?.d && typeof next.sc_usage.d === "object") {
        const keys = Object.keys(next.sc_usage.d).sort();
        if (keys.length > 14) {
          const d = {};
          for (const k of keys.slice(-14)) d[k] = next.sc_usage.d[k];
          next.sc_usage = { ...next.sc_usage, d };
        }
      }
    },
    () => {
      delete next.sc_agent_plugin;
    },
    () => {
      delete next.sc_plan_updated;
    },
    () => {
      if (Array.isArray(next.sc_credited_sessions)) {
        next.sc_credited_sessions = next.sc_credited_sessions.slice(-4);
      }
    },
    () => {
      if (Array.isArray(next.sc_recent_billing)) {
        next.sc_recent_billing = next.sc_recent_billing.slice(0, 4).map(compactRecentBillingRow);
      }
    },
    () => {
      if (next.sc_usage && typeof next.sc_usage === "object") {
        delete next.sc_usage.life_in;
        delete next.sc_usage.life_saved;
      }
    },
    () => {
      if (next.sc_usage?.d) {
        const { d: _drop, ...rest } = next.sc_usage;
        next.sc_usage = rest;
      }
    },
    () => {
      delete next.sc_heard;
      delete next.sc_onboard_done;
      delete next.sc_onboard_step;
      delete next.sc_power_celebrate;
    },
    () => {
      // Keep the newest credited session: it is the only top-up idempotency guard
      // when Firestore is off. Deleting it re-credits the same payment on retry.
      if (Array.isArray(next.sc_credited_sessions)) {
        next.sc_credited_sessions = next.sc_credited_sessions.slice(-1);
      }
    },
    () => {
      if (Array.isArray(next.sc_recent_billing)) next.sc_recent_billing = next.sc_recent_billing.slice(0, 2);
    },
    () => {
      if (Array.isArray(next.sc_recent_billing)) next.sc_recent_billing = next.sc_recent_billing.slice(0, 1);
    },
    () => {
      if (Array.isArray(next.sc_key_ids) && next.sc_key_ids.length > 8) {
        next.sc_key_ids = next.sc_key_ids.slice(-8);
      }
    },
    () => {
      if (Array.isArray(next.sc_key_ids) && next.sc_key_ids.length > 4) {
        next.sc_key_ids = next.sc_key_ids.slice(-4);
      }
    },
    () => {
      if (Array.isArray(next.sc_key_ids) && next.sc_key_ids.length > 2) {
        next.sc_key_ids = next.sc_key_ids.slice(-2);
      }
    },
  ];
  let i = 0;
  while (claimsByteLength(next) > AUTH_CLAIMS_MAX_BYTES && i < steps.length) {
    steps[i++]();
  }
  return next;
}

/** Last-resort trim when fitCustomClaims still exceeds Firebase's 1KB cap. */
function emergencyFitCustomClaims(claims) {
  const next = fitCustomClaims(claims);
  if (next.sc_usage && typeof next.sc_usage === "object") {
    delete next.sc_usage.life_in;
    delete next.sc_usage.life_saved;
    delete next.sc_usage.d;
  }
  delete next.sc_heard;
  delete next.sc_onboard_done;
  delete next.sc_onboard_step;
  delete next.sc_power_celebrate;
  if (Array.isArray(next.sc_credited_sessions)) {
    next.sc_credited_sessions = next.sc_credited_sessions.slice(-1);
  }
  if (Array.isArray(next.sc_recent_billing)) {
    next.sc_recent_billing = next.sc_recent_billing.slice(0, 1).map(compactRecentBillingRow);
  }
  if (Array.isArray(next.sc_key_ids) && next.sc_key_ids.length > 2) {
    next.sc_key_ids = next.sc_key_ids.slice(-2);
  }
  return next;
}

async function setBillingClaims(uid, claims) {
  let fitted = fitCustomClaims(claims);
  if (claimsByteLength(fitted) > AUTH_CLAIMS_MAX_BYTES) {
    fitted = emergencyFitCustomClaims(claims);
    if (claimsByteLength(fitted) <= AUTH_CLAIMS_MAX_BYTES) {
      console.warn("billing-ledger: emergency claims trim applied", { uid, bytes: claimsByteLength(fitted) });
    }
  }
  if (claimsByteLength(fitted) > AUTH_CLAIMS_MAX_BYTES) {
    throw billingError("billing_unavailable", "Billing claims payload too large");
  }
  await admin().auth().setCustomUserClaims(uid, fitted);
}

function newClaimsWriteId() {
  return crypto.randomBytes(6).toString("hex");
}

function claimsWriteHeld(after, writeId) {
  return String(after?.sc_write_id || "") === String(writeId || "");
}

function claimsConflictToken(claims) {
  return `${Number(claims?.sc_billing_rev || 0)}:${String(claims?.sc_write_id || "")}`;
}

/**
 * Read-modify-write Auth custom claims from a live snapshot.
 * Re-reads once before writing; retries if billing rev/write_id moved.
 * Stamps `sc_write_id` and verifies it stuck so a stale overlapping write
 * cannot both "succeed" at the same revision.
 *
 * This is not compare-and-swap. Auth has no conditional writes. A writer that
 * verifies, then gets overwritten, can still lose. Do not add more monetary
 * state to claims — use a transactional store for a real ledger.
 */
/**
 * Per-uid in-process write queue. Fly runs one machine per app, so this removes the
 * same-user read-modify-write race (parallel agent calls, concurrent gateway settles)
 * that exhausted retries and surfaced as 503 billing_unavailable. Cross-process races
 * still fall through to the conflict-detect/retry loop below.
 */
const claimsQueues = new Map();
function withClaimsLock(uid, fn) {
  const key = String(uid);
  const prev = claimsQueues.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  claimsQueues.set(key, tail);
  tail.then(() => {
    if (claimsQueues.get(key) === tail) claimsQueues.delete(key);
  });
  return run;
}

function claimsRetryDelay(attempt) {
  return 60 * 2 ** attempt + Math.floor(Math.random() * 80);
}

const CLAIMS_THROTTLED = /too fast|quota|rate/i;

function patchUserClaims(uid, mutator, opts = {}) {
  // The account's credit is on its claims, and the API app writes them. The gateway is another
  // process: a write from here could undo a top-up, so it may only write its own records.
  if (process.env.SC_API_SURFACE === "gateway" && !isGatewayUid(uid)) {
    return Promise.reject(new Error("The gateway must not write account claims"));
  }
  return withClaimsLock(uid, () => patchUserClaimsUnlocked(uid, mutator, opts));
}

async function patchUserClaimsUnlocked(uid, mutator, opts = {}) {
  const verify = opts.verify;
  const attempts = Math.max(1, Number(opts.attempts) || 5);
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, claimsRetryDelay(i - 1)));
    let first;
    try {
      first = await admin().auth().getUser(uid);
    } catch (err) {
      // Firebase Auth per-user write throttle ("Operation too fast"): back off and retry.
      if (CLAIMS_THROTTLED.test(String(err?.message || ""))) { lastErr = err; continue; }
      throw err;
    }
    const before = { ...(first.customClaims || {}) };
    const token = claimsConflictToken(before);
    const draft = mutator({ ...before });
    if (!draft || typeof draft !== "object") {
      throw new Error("patchUserClaims mutator must return a claims object");
    }
    const writeId = newClaimsWriteId();
    const intended = { ...draft, sc_write_id: writeId };

    const second = await admin().auth().getUser(uid);
    if (claimsConflictToken(second.customClaims || {}) !== token) {
      lastErr = new Error("claims_patch_conflict");
      continue;
    }

    try {
      await setBillingClaims(uid, intended);
    } catch (err) {
      // A throttled write did not land, so retrying cannot double-apply.
      if (CLAIMS_THROTTLED.test(String(err?.message || ""))) { lastErr = err; continue; }
      throw err;
    }
    const after = (await admin().auth().getUser(uid)).customClaims || {};
    const held = claimsWriteHeld(after, writeId);
    const extraOk = verify ? verify(after, { before, intended }) : true;
    if (held && extraOk) return after;
    if (held) {
      // Our write landed but verify can't see its marker. Retrying would apply the
      // mutation again (double credit / double burn), so stop here.
      const err = new Error("claims_patch_unverified");
      err.code = "claims_patch_unverified";
      throw err;
    }
    lastErr = new Error("claims_patch_conflict");
  }
  const err = lastErr || new Error("claims_patch_conflict");
  err.code = "claims_patch_conflict";
  throw err;
}

async function stampOwnerClaim(uid, field, value) {
  if (!uid || !initFirebaseAdmin()) return false;
  try {
    await patchUserClaims(
      uid,
      (live) => ({ ...live, [field]: value }),
      { verify: (after) => after[field] === value }
    );
    return true;
  } catch (err) {
    console.warn("stampOwnerClaim failed:", field, err.message || err);
    return false;
  }
}

/** Auth claims watermark ids are capped for the ~1KB custom-claims budget. */
const CLAIMS_REQUEST_ID_MAX = 40;

function claimsRequestId(rid) {
  return String(rid || "").slice(0, CLAIMS_REQUEST_ID_MAX);
}

function recentBillingRow(recent, rid) {
  const want = claimsRequestId(rid);
  if (!want) return null;
  const rows = Array.isArray(recent) ? recent : [];
  // Match truncated-or-full: older rows and fitCustomClaims both store ≤40 chars.
  return rows.find((r) => r && claimsRequestId(r.i) === want) || null;
}

/**
 * When Cloud Firestore is disabled/unavailable, bill via Auth claims only.
 * Uses patchUserClaims (live merge + unique sc_write_id). Replay text is not
 * stored (claims size); retries recompress but do not double-bill when the
 * request id is already on sc_recent_billing.
 */
async function applyUsageAndBurnClaimsFallback({
  uid,
  tokensIn,
  tokensOut,
  tokensSaved,
  claims = {},
  requestId,
  fingerprint,
  response = null,
}) {
  const rid = sanitizeRequestId(requestId);
  const fp = String(fingerprint || "").trim() || null;
  if (!rid) throw billingError("billing_unavailable", "Billing request id required");

  let already = false;
  try {
    // Credit the gateway has spent is not there to burn, but only the gateway records its spend:
    // plan against what is left, and take the burn off the stored balance.
    const gateway = claims.sc_credit_balance_usd == null ? null : await readGatewayRecord(uid);
    const after = await patchUserClaims(
      uid,
      (live) => {
        const liveClaims = mergeLiveClaims(live, claims);
        const recent = Array.isArray(liveClaims.sc_recent_billing)
          ? liveClaims.sc_recent_billing
          : [];
        const prior = recentBillingRow(recent, rid);
        if (prior) {
          assertUsageIdempotencyMatch(
            {
              fingerprint: prior.f || null,
              tokens_in: prior.tin,
              tokens_out: prior.tout,
              tokens_saved: prior.ts,
            },
            { fingerprint: fp, tokensIn, tokensOut, tokensSaved }
          );
          already = true;
          return liveClaims;
        }

        const prevRev = Number(liveClaims.sc_billing_rev || 0) || 0;
        const ledger = normalizeLedger(null, applyGatewaySpend(liveClaims, gateway));
        const planned = planUsageBurn(ledger, {
          tokensIn,
          tokensOut,
          tokensSaved,
          claims: liveClaims,
        });
        already = false;
        const packed = bumpPackedDays(
          liveClaims.sc_usage?.month === planned.ledger.month
            ? { m: planned.ledger.month, d: liveClaims.sc_usage.d || {} }
            : { m: planned.ledger.month, d: {} },
          {
            month: planned.ledger.month,
            day: dayKey(),
            tokens_in: tokensIn,
            tokens_saved: tokensSaved,
            requests: 1,
          }
        );
        return {
          ...liveClaims,
          sc_billing_rev: prevRev + 1,
          sc_usage: {
            month: planned.ledger.month,
            requests: planned.ledger.requests,
            tokens_in: planned.ledger.tokens_in,
            tokens_out: planned.ledger.tokens_out,
            tokens_saved: planned.ledger.tokens_saved,
            tokens_reported: planned.ledger.tokens_reported || 0,
            d: packed.d,
          },
          sc_credit_balance_usd: roundUsd(
            Number(liveClaims.sc_credit_balance_usd || 0) - microsToUsd(planned.burned_micros)
          ),
          sc_recent_billing: [
            {
              i: claimsRequestId(rid),
              f: fp ? fp.slice(0, 16) : null,
              tin: Number(tokensIn) || 0,
              tout: Number(tokensOut) || 0,
              ts: Number(tokensSaved) || 0,
              b: planned.burned_micros,
              t: Date.now(),
            },
            ...recent,
          ].slice(0, 4),
        };
      },
      {
        verify: (afterClaims) => Boolean(recentBillingRow(afterClaims.sc_recent_billing, rid)),
      }
    );
    const liveAfter = applyGatewaySpend(mergeLiveClaims(after, claims), gateway);
    const prior = recentBillingRow(liveAfter.sc_recent_billing, rid);
    clearClaimsPendingLease(uid, rid);
    return {
      burned_micros: Number(prior?.b || 0),
      ledger: normalizeLedger(null, liveAfter),
      already,
      request_id: rid,
      fingerprint: prior?.f || fp,
      response: already ? null : sanitizeReplayResponse(response),
      backend: "claims-fallback",
    };
  } catch (err) {
    if (
      err?.paywall ||
      err?.code === "free_quota_exhausted" ||
      err?.code === "credits_exhausted" ||
      err?.code === "idempotency_conflict"
    ) {
      throw err;
    }
    console.error("claims billing patch exhausted:", err?.message || err);
    throw billingError("billing_unavailable", "Billing ledger unavailable");
  }
}

const IDEMPOTENCY_LEASE_MS = 90_000;
/** Keep replayable compressed_text this long; billing metadata is retained longer. */
const { REPLAY_TTL_MS } = require("./retention");

function usageDocExpiredReplay(data) {
  if (!data || !data.response) return true;
  const created = Date.parse(data.response_expires_at || data.created_at || 0);
  if (!Number.isFinite(created)) return false;
  // Prefer explicit expiry; else created_at + TTL
  if (data.response_expires_at) return Date.now() > created;
  return Date.now() - created > REPLAY_TTL_MS;
}

/** Same-instance pending leases for claims-fallback (not cross-instance). */
const claimsPendingLeases = new Map();

function claimsPendingKey(uid, rid) {
  return `${String(uid || "")}:${claimsRequestId(rid)}`;
}

function getClaimsPendingLease(uid, rid) {
  const key = claimsPendingKey(uid, rid);
  const row = claimsPendingLeases.get(key);
  if (!row) return null;
  if (Number(row.lease_until || 0) <= Date.now()) {
    claimsPendingLeases.delete(key);
    return null;
  }
  return row;
}

function markClaimsPendingLease(uid, rid, fp) {
  const key = claimsPendingKey(uid, rid);
  const lease_until = Date.now() + IDEMPOTENCY_LEASE_MS;
  claimsPendingLeases.set(key, { fingerprint: fp || null, lease_until });
  if (claimsPendingLeases.size > 2000) {
    const now = Date.now();
    for (const [k, v] of claimsPendingLeases) {
      if (Number(v.lease_until || 0) <= now) claimsPendingLeases.delete(k);
    }
  }
  return lease_until;
}

function clearClaimsPendingLease(uid, rid) {
  claimsPendingLeases.delete(claimsPendingKey(uid, rid));
}

async function claimsIdempotencyLease(uid, rid, fp) {
  const fresh = await admin().auth().getUser(uid);
  const live = mergeLiveClaims(fresh.customClaims, {});
  const recent = Array.isArray(live.sc_recent_billing) ? live.sc_recent_billing : [];
  const prior = recentBillingRow(recent, rid);
  if (prior) {
    clearClaimsPendingLease(uid, rid);
    assertUsageIdempotencyMatch(
      {
        fingerprint: prior.f || null,
        tokens_in: prior.tin,
        tokens_out: prior.tout,
        tokens_saved: prior.ts,
      },
      {
        fingerprint: fp,
        tokensIn: prior.tin,
        tokensOut: prior.tout,
        tokensSaved: prior.ts,
      }
    );
    return {
      status: "completed",
      data: {
        fingerprint: prior.f || fp,
        tokens_in: prior.tin,
        tokens_out: prior.tout,
        tokens_saved: prior.ts,
        burned_micros: prior.b,
        response: null,
      },
      backend: "claims-fallback",
    };
  }
  const pending = getClaimsPendingLease(uid, rid);
  if (pending) {
    if (pending.fingerprint && fp && !fingerprintsMatch(pending.fingerprint, fp)) {
      throw billingError(
        "idempotency_conflict",
        "Idempotency-Key reused with a different request payload"
      );
    }
    return {
      status: "pending",
      data: { fingerprint: pending.fingerprint || fp, lease_until: pending.lease_until },
      backend: "claims-fallback",
    };
  }
  // Best-effort single-flight on this isolate only. Cross-instance still needs
  // Firestore/Redis — Auth claims cannot lease conditionally.
  markClaimsPendingLease(uid, rid, fp);
  return { status: "acquired", backend: "claims-fallback" };
}

/**
 * Pre-compression single-flight lease for Idempotency-Key.
 * @returns {{ status: 'acquired'|'completed'|'pending', data?: object }}
 */
async function reserveIdempotencyLease(uid, requestId, fingerprint) {
  const rid = sanitizeRequestId(requestId);
  const fp = String(fingerprint || "").trim() || null;
  if (!uid || !rid || !initFirebaseAdmin()) {
    throw billingError("billing_unavailable", "Billing ledger unavailable");
  }
  const { skipFirestore } = require("./firebase-off");
  if (skipFirestore()) {
    return claimsIdempotencyLease(uid, rid, fp);
  }
  try {
    return await withFirestoreTimeout(() => {
      const usageRef = db().collection("billing_usage").doc(`${uid}:${rid}`);
      return db().runTransaction(async (tx) => {
      const snap = await tx.get(usageRef);
      const now = Date.now();
      if (snap.exists) {
        const prev = snap.data() || {};
        if (prev.status === "completed" || (prev.response && prev.status !== "pending")) {
          assertUsageIdempotencyMatch(prev, {
            fingerprint: fp,
            tokensIn: prev.tokens_in,
            tokensOut: prev.tokens_out,
            tokensSaved: prev.tokens_saved,
          });
          return { status: "completed", data: prev };
        }
        if (prev.status === "pending") {
          const until = Number(prev.lease_until || 0);
          if (until > now) {
            if (prev.fingerprint && fp && !fingerprintsMatch(prev.fingerprint, fp)) {
              throw billingError(
                "idempotency_conflict",
                "Idempotency-Key reused with a different request payload"
              );
            }
            return { status: "pending", data: prev };
          }
          // Expired lease — take over.
        } else if (prev.fingerprint && fp && !fingerprintsMatch(prev.fingerprint, fp)) {
          throw billingError(
            "idempotency_conflict",
            "Idempotency-Key reused with a different request payload"
          );
        }
      }
      tx.set(
        usageRef,
        {
          uid,
          request_id: rid,
          fingerprint: fp,
          status: "pending",
          lease_until: now + IDEMPOTENCY_LEASE_MS,
          created_at: new Date().toISOString(),
        },
        { merge: true }
      );
      return { status: "acquired" };
    });
    });
  } catch (err) {
    if (err.paywall || err.code === "idempotency_conflict") {
      throw err;
    }
    markFirestoreDown(err);
    console.warn("reserveIdempotencyLease unavailable — claims fallback:", err?.message || err);
    try {
      return await claimsIdempotencyLease(uid, rid, fp);
    } catch (fallbackErr) {
      if (fallbackErr.code === "idempotency_conflict") throw fallbackErr;
    }
    return { status: "acquired", backend: "claims-fallback" };
  }
}

async function releaseIdempotencyLease(uid, requestId) {
  const rid = sanitizeRequestId(requestId);
  // Claims-fallback leases live in memory; clear them too or a same-key retry 409s for 90s.
  if (uid && rid) clearClaimsPendingLease(uid, rid);
  if (!uid || !rid || !initFirebaseAdmin()) return;
  const { skipFirestore } = require("./firebase-off");
  if (skipFirestore()) return;
  try {
    const usageRef = db().collection("billing_usage").doc(`${uid}:${rid}`);
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(usageRef);
      if (!snap.exists) return;
      const prev = snap.data() || {};
      if (prev.status === "pending") tx.delete(usageRef);
    });
  } catch (err) {
    console.warn("releaseIdempotencyLease failed:", err?.message || err);
  }
}

/**
 * Mirror only ledger-owned claim fields. Never re-apply a stale claimsBase over
 * fresher Auth state (plan / subscription / preferences from webhooks).
 */
async function mirrorClaims(uid, ledger) {
  if (!uid || !initFirebaseAdmin()) return;
  try {
    await patchUserClaims(uid, (prev) => ({
      ...prev,
      sc_usage: {
        month: ledger.month,
        requests: ledger.requests,
        tokens_in: ledger.tokens_in,
        tokens_out: ledger.tokens_out,
        tokens_saved: ledger.tokens_saved,
        tokens_reported: ledger.tokens_reported,
        ...(prev.sc_usage?.month === ledger.month && prev.sc_usage?.d
          ? { d: prev.sc_usage.d }
          : {}),
        ...(Number(prev.sc_usage?.life_in) > 0 ? { life_in: Number(prev.sc_usage.life_in) } : {}),
        ...(Number(prev.sc_usage?.life_saved) > 0
          ? { life_saved: Number(prev.sc_usage.life_saved) }
          : {}),
      },
      sc_credit_balance_usd: roundUsd(microsToUsd(ledger.credit_balance_micros)),
      ...(ledger.credit_limit_usd != null
        ? { sc_credit_limit_usd: ledger.credit_limit_usd }
        : {}),
      ...(ledger.auto_recharge != null ? { sc_auto_recharge: Boolean(ledger.auto_recharge) } : {}),
      sc_auto_recharge_cycle: Number(ledger.auto_recharge_cycle || 0) || 0,
      ...(ledger.customer_id ? { sc_customer_id: ledger.customer_id } : {}),
    }));
  } catch (err) {
    console.warn("billing-ledger claim mirror failed:", err.message || err);
  }
}

/**
 * Sanitize client/server request ids for Firestore doc ids.
 * @returns {string|null}
 */
function sanitizeRequestId(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length < 8 || s.length > 128) return null;
  if (!/^[\w.:-]+$/.test(s)) return null;
  return s;
}

/**
 * Atomically record usage and burn prepaid credit.
 * Idempotent via billing_usage/{uid}:{requestId} (create-once), bound to a
 * server-calculated request fingerprint so key reuse with a different payload
 * returns idempotency_conflict (409) instead of already:true.
 * Throws paywall / billing_unavailable — never silently under-charges.
 */
/** Cap stored replay payloads (Firestore 1 MiB doc limit; leave headroom). */
const MAX_REPLAY_TEXT_CHARS = 400_000;

function sanitizeReplayResponse(response) {
  if (!response || typeof response !== "object") return null;
  const text = String(response.compressed_text || "").slice(0, MAX_REPLAY_TEXT_CHARS);
  if (!text) return null;
  return {
    compressed_text: text,
    original_tokens: Number(response.original_tokens) || 0,
    kept_tokens: Number(response.kept_tokens) || 0,
    tokens_saved: Number(response.tokens_saved) || 0,
    tokens_saved_pct: Number(response.tokens_saved_pct) || 0,
    kv_savings_pct: Number(response.kv_savings_pct) || 0,
    mode: response.mode || null,
    policy_name: response.policy_name || null,
    keep_ratio: response.keep_ratio ?? null,
    coding_agent: response.coding_agent || null,
    source: response.source || null,
    fallback_reason: typeof response.fallback_reason === "string" ? response.fallback_reason.slice(0, 200) : null,
    warnings: Array.isArray(response.warnings)
      ? response.warnings.filter(warning => typeof warning === "string").slice(0, 20).map(warning => warning.slice(0, 2000))
      : [],
    compression_safety: response.compression_safety && typeof response.compression_safety === "object"
      ? Object.fromEntries(["status", "reason", "token_count_method", "semantic_verification"]
        .filter(key => typeof response.compression_safety[key] === "string")
        .map(key => [key, response.compression_safety[key].slice(0, 200)]))
      : null,
    cache_prefix_applied: Boolean(response.cache_prefix_applied),
    ccr: response.ccr || null,
    latency_ms: Number(response.latency_ms) || 0,
    // Safety and quota notices must survive an Idempotency-Key replay.
    ...(response.query_mode ? { query_mode: String(response.query_mode) } : {}),
    ...(response.notice ? { notice: String(response.notice).slice(0, 600) } : {}),
    ...(response.compression_warning ? { compression_warning: String(response.compression_warning).slice(0, 600) } : {}),
    ...(response.quota && typeof response.quota === "object" ? { quota: response.quota } : {}),
    ...(response.quota_warning ? { quota_warning: String(response.quota_warning).slice(0, 600) } : {}),
  };
}

/**
 * Lookup a prior compress billing row for Idempotency-Key replay.
 * @returns {Promise<object|null>}
 */
async function lookupUsageReplay(uid, requestId) {
  const rid = sanitizeRequestId(requestId);
  if (!uid || !rid) return null;
  const { skipFirestore } = require("./firebase-off");
  if (skipFirestore()) return null;
  if (!initFirebaseAdmin()) return null;
  try {
    const snap = await db().collection("billing_usage").doc(`${uid}:${rid}`).get();
    if (!snap.exists) return null;
    const data = snap.data() || null;
    if (!data || data.status === "pending") return null;
    if (data.response && usageDocExpiredReplay(data)) {
      // Drop expired replay body; keep billing metadata for audit / conflict checks.
      const { response, ...meta } = data;
      try {
        await db().collection("billing_usage").doc(`${uid}:${rid}`).set(
          { response: null, response_expired_at: new Date().toISOString() },
          { merge: true }
        );
      } catch (_) {
        /* best-effort TTL scrub */
      }
      return { ...meta, response: null };
    }
    return data;
  } catch (err) {
    if (!isFirestoreBackendDown(err)) {
      console.warn("lookupUsageReplay failed:", err?.message || err);
    }
    return null;
  }
}

async function applyUsageAndBurn(opts) {
  const result = await applyUsageAndBurnInner(opts);
  if (result && !result.already) {
    try {
      const { bumpGlobalTokenStats } = require("./global-token-stats");
      void bumpGlobalTokenStats({
        tokensIn: opts.tokensIn,
        tokensSaved: opts.tokensSaved,
      });
    } catch {
      /* public counter is best-effort */
    }
  }
  return result;
}

async function applyUsageAndBurnInner({
  uid,
  tokensIn,
  tokensOut,
  tokensSaved,
  claims = {},
  requestId,
  fingerprint,
  response = null,
}) {
  if (!uid) throw new Error("uid required");
  const rid = sanitizeRequestId(requestId);
  if (!rid) {
    throw billingError("billing_unavailable", "Billing request id required");
  }
  const fp = String(fingerprint || "").trim() || null;
  const replay = sanitizeReplayResponse(response);
  if (!initFirebaseAdmin()) {
    throw billingError("billing_unavailable", "Billing ledger unavailable");
  }

  const { skipFirestore } = require("./firebase-off");
  if (skipFirestore()) {
    return applyUsageAndBurnClaimsFallback({
      uid,
      tokensIn,
      tokensOut,
      tokensSaved,
      claims,
      requestId: rid,
      fingerprint: fp,
      response,
    });
  }

  let result;
  try {
    result = await withFirestoreTimeout(() => {
      const ref = db().collection("billing").doc(uid);
      const usageRef = db().collection("billing_usage").doc(`${uid}:${rid}`);
      return db().runTransaction(async (tx) => {
      const usageSnap = await tx.get(usageRef);
      const snap = await tx.get(ref);
      const ledger = normalizeLedger(snap.exists ? snap.data() : null, claims);
      const expiresAt = new Date(Date.now() + REPLAY_TTL_MS).toISOString();
      // Firestore TTL policy field (configure TTL on billing_usage.expireAt in GCP).
      let expireAt;
      try {
        expireAt = require("firebase-admin").firestore.Timestamp.fromMillis(
          Date.now() + REPLAY_TTL_MS
        );
      } catch {
        expireAt = new Date(Date.now() + REPLAY_TTL_MS);
      }

      if (usageSnap.exists) {
        const prev = usageSnap.data() || {};
        assertUsageIdempotencyMatch(prev, {
          fingerprint: fp,
          tokensIn,
          tokensOut,
          tokensSaved,
        });

        // Complete a pending lease from reserveIdempotencyLease (single-flight).
        if (prev.status === "pending") {
          const planned = planUsageBurn(ledger, { tokensIn, tokensOut, tokensSaved, claims });
          tx.set(ref, planned.ledger, { merge: true });
          tx.set(
            usageRef,
            {
              uid,
              request_id: rid,
              fingerprint: fp,
              status: "completed",
              tokens_in: Number(tokensIn) || 0,
              tokens_out: Number(tokensOut) || 0,
              tokens_saved: Number(tokensSaved) || 0,
              burned_micros: planned.burned_micros,
              created_at: prev.created_at || new Date().toISOString(),
              completed_at: new Date().toISOString(),
              response_expires_at: expiresAt,
              expireAt,
              ...(replay ? { response: replay } : {}),
              lease_until: null,
            },
            { merge: true }
          );
          return {
            ...planned,
            already: false,
            request_id: rid,
            fingerprint: fp,
            response: replay,
          };
        }

        // Already completed — optional response backfill.
        if (replay && !prev.response) {
          tx.set(
            usageRef,
            { response: replay, response_expires_at: expiresAt, expireAt, status: "completed" },
            { merge: true }
          );
        }
        return {
          burned_micros: Number(prev.burned_micros || 0),
          ledger,
          already: true,
          request_id: rid,
          fingerprint: prev.fingerprint || fp || null,
          response: prev.response || replay || null,
        };
      }

      const planned = planUsageBurn(ledger, { tokensIn, tokensOut, tokensSaved, claims });
      tx.set(ref, planned.ledger, { merge: true });
      tx.set(
        usageRef,
        {
          uid,
          request_id: rid,
          fingerprint: fp,
          status: "completed",
          tokens_in: Number(tokensIn) || 0,
          tokens_out: Number(tokensOut) || 0,
          tokens_saved: Number(tokensSaved) || 0,
          burned_micros: planned.burned_micros,
          created_at: new Date().toISOString(),
          completed_at: new Date().toISOString(),
          response_expires_at: expiresAt,
          expireAt,
          ...(replay ? { response: replay } : {}),
        },
        { merge: false }
      );
      return {
        ...planned,
        already: false,
        request_id: rid,
        fingerprint: fp,
        response: replay,
      };
    });
    });
  } catch (err) {
    if (err.paywall || err.code === "free_quota_exhausted" || err.code === "credits_exhausted" || err.code === "idempotency_conflict") {
      throw err;
    }
    markFirestoreDown(err);
    console.warn(
      "billing-ledger: Firestore txn failed — claims billing fallback:",
      err?.code,
      err?.message || err
    );
    try {
      return await applyUsageAndBurnClaimsFallback({
        uid,
        tokensIn,
        tokensOut,
        tokensSaved,
        claims,
        requestId: rid,
        fingerprint: fp,
        response,
      });
    } catch (fallbackErr) {
      if (
        fallbackErr.paywall ||
        fallbackErr.code === "free_quota_exhausted" ||
        fallbackErr.code === "credits_exhausted" ||
        fallbackErr.code === "idempotency_conflict"
      ) {
        throw fallbackErr;
      }
      console.error("billing-ledger claims fallback failed:", fallbackErr?.message || fallbackErr);
      throw billingError("billing_unavailable", "Billing ledger unavailable");
    }
  }

  if (!result.already) {
    await mirrorClaims(uid, result.ledger);
  }
  return result;
}

function sessionAlreadyCredited(claims, ledger, key) {
  const credited = Array.isArray(claims?.sc_credited_sessions) ? claims.sc_credited_sessions : [];
  const keys = Array.isArray(ledger?.credited_keys) ? ledger.credited_keys : [];
  return credited.includes(key) || keys.includes(key);
}

/**
 * When Cloud Firestore is disabled/unavailable, credit via Auth claims only.
 * Idempotent on sc_credited_sessions / credited_keys. Same patch/write_id
 * retry as usage burns so two distinct Stripe sessions cannot both read $0
 * and both write $10.
 */
async function creditBalanceClaimsFallback({
  uid,
  creditUsd,
  creditKey,
  claims = {},
  patch = {},
  firstPayBonusUsd = 0,
}) {
  const key = String(creditKey);
  let already = false;
  let bonusUsd = 0;
  const paymentUsd = Number(creditUsd) || 0;

  try {
    const after = await patchUserClaims(
      uid,
      (live) => {
        const liveClaims = mergeLiveClaims(live, claims);
        const ledger = normalizeLedger(null, liveClaims);
        if (sessionAlreadyCredited(liveClaims, ledger, key)) {
          already = true;
          bonusUsd = 0;
          return liveClaims;
        }

        const credited = Array.isArray(liveClaims.sc_credited_sessions)
          ? liveClaims.sc_credited_sessions
          : [];
        const keys = Array.isArray(ledger.credited_keys) ? ledger.credited_keys : [];
        const wantBonus = Math.max(0, Number(firstPayBonusUsd) || 0);
        bonusUsd = wantBonus > 0 && !liveClaims.sc_first_pay_bonus_at ? wantBonus : 0;
        const add = usdToMicros(paymentUsd + bonusUsd);
        ledger.credit_balance_micros = Number(ledger.credit_balance_micros || 0) + add;
        if (patch.credit_limit_usd != null) {
          ledger.credit_limit_usd = normalizeCreditLimitUsd(patch.credit_limit_usd);
        }
        if (patch.auto_recharge != null) ledger.auto_recharge = Boolean(patch.auto_recharge);
        if (patch.auto_recharge_cycle != null) {
          ledger.auto_recharge_cycle = Math.max(0, Number(patch.auto_recharge_cycle) || 0);
        }
        if (patch.customer_id) ledger.customer_id = patch.customer_id;
        ledger.credited_keys = [...keys.filter((k) => k !== key).slice(-39), key];
        ledger.updated_at = new Date().toISOString();
        already = false;
        const prevRev = Number(liveClaims.sc_billing_rev || 0) || 0;
        const bonusPatch =
          bonusUsd > 0
            ? {
                sc_first_pay_bonus_at: new Date().toISOString(),
                sc_first_pay_bonus_usd: bonusUsd,
              }
            : {};
        return {
          ...liveClaims,
          sc_billing_rev: prevRev + 1,
          sc_plan: paidPlanOrPayg(liveClaims.sc_plan),
          sc_subscription_status: "active",
          sc_metered: false,
          sc_usage: {
            month: ledger.month,
            requests: ledger.requests,
            tokens_in: ledger.tokens_in,
            tokens_out: ledger.tokens_out,
            tokens_saved: ledger.tokens_saved,
            tokens_reported: ledger.tokens_reported || 0,
            ...(Number(liveClaims.sc_usage?.life_in) > 0
              ? { life_in: Number(liveClaims.sc_usage.life_in) }
              : {}),
            ...(Number(liveClaims.sc_usage?.life_saved) > 0
              ? { life_saved: Number(liveClaims.sc_usage.life_saved) }
              : {}),
            ...(liveClaims.sc_usage?.month === ledger.month && liveClaims.sc_usage?.d
              ? { d: liveClaims.sc_usage.d }
              : {}),
          },
          sc_credit_balance_usd: roundUsd(microsToUsd(ledger.credit_balance_micros)),
          sc_credit_limit_usd: ledger.credit_limit_usd,
          sc_auto_recharge: Boolean(ledger.auto_recharge),
          sc_auto_recharge_cycle: Number(ledger.auto_recharge_cycle || 0) || 0,
          sc_credited_sessions: [...credited.filter((k) => k !== key).slice(-39), key],
          ...(ledger.customer_id ? { sc_customer_id: ledger.customer_id } : {}),
          ...bonusPatch,
        };
      },
      {
        verify: (afterClaims) => {
          const credited = Array.isArray(afterClaims.sc_credited_sessions)
            ? afterClaims.sc_credited_sessions
            : [];
          return credited.includes(key);
        },
      }
    );
    // The credit has landed: a failed read here must not report it as failed.
    const liveAfter = mergeLiveClaims(after, claims);
    const ledger = normalizeLedger(null, await withGatewaySpend(uid, liveAfter).catch(() => liveAfter));
    return {
      applied: true,
      already,
      ledger,
      balance: roundUsd(microsToUsd(ledger.credit_balance_micros)),
      credit_usd: already ? 0 : paymentUsd,
      bonus_usd: already ? 0 : bonusUsd,
      backend: "claims-fallback",
    };
  } catch (err) {
    console.error("claims credit patch exhausted:", err?.message || err);
    throw billingError("billing_unavailable", "Billing ledger unavailable");
  }
}

/**
 * Credit prepaid balance. Idempotent via permanent billing_credits/{creditKey}.
 * Optional first-pay bonus is create-once via billing_bonus/{uid}:first_pay
 * (not Auth claims — avoids concurrent Checkout double-bonus races).
 * Falls back to Auth claims when Cloud Firestore is disabled/unavailable.
 *
 * @param {number} [firstPayBonusUsd=0] candidate bonus; txn grants at most once ever
 */
async function creditBalance({
  uid,
  creditUsd,
  creditKey,
  claims = {},
  patch = {},
  firstPayBonusUsd = 0,
}) {
  if (!uid || !creditKey) return { applied: false, reason: "missing_args" };
  if (!initFirebaseAdmin()) return { applied: false, reason: "firebase_unavailable" };

  const { skipFirestore } = require("./firebase-off");
  if (skipFirestore()) {
    return creditBalanceClaimsFallback({
      uid,
      creditUsd,
      creditKey,
      claims,
      patch,
      firstPayBonusUsd,
    });
  }

  const wantBonus = Math.max(0, Number(firstPayBonusUsd) || 0);

  let result;
  try {
    result = await withFirestoreTimeout(() => {
      const ref = db().collection("billing").doc(uid);
      const creditRef = db().collection("billing_credits").doc(String(creditKey));
      const bonusRef = db().collection("billing_bonus").doc(`${uid}:first_pay`);
      return db().runTransaction(async (tx) => {
      const creditSnap = await tx.get(creditRef);
      const bonusSnap = wantBonus > 0 ? await tx.get(bonusRef) : null;
      const snap = await tx.get(ref);
      const ledger = normalizeLedger(snap.exists ? snap.data() : null, claims);

      if (creditSnap.exists) {
        const prevCredit = creditSnap.data() || {};
        return {
          applied: true,
          already: true,
          ledger,
          balance: roundUsd(microsToUsd(ledger.credit_balance_micros)),
          credit_usd: Number(prevCredit.credit_usd || 0),
          bonus_usd: Number(prevCredit.bonus_usd || 0),
        };
      }

      let bonusUsd = 0;
      if (wantBonus > 0 && bonusSnap && !bonusSnap.exists) {
        bonusUsd = wantBonus;
        tx.set(
          bonusRef,
          {
            uid,
            kind: "first_pay",
            credit_usd: bonusUsd,
            credit_key: String(creditKey),
            created_at: new Date().toISOString(),
          },
          { merge: false }
        );
      }

      const paymentUsd = Number(creditUsd) || 0;
      const totalUsd = paymentUsd + bonusUsd;
      const add = usdToMicros(totalUsd);
      ledger.credit_balance_micros = Number(ledger.credit_balance_micros || 0) + add;
      if (patch.credit_limit_usd != null) {
        ledger.credit_limit_usd = normalizeCreditLimitUsd(patch.credit_limit_usd);
      }
      if (patch.auto_recharge != null) ledger.auto_recharge = Boolean(patch.auto_recharge);
      if (patch.auto_recharge_cycle != null) {
        ledger.auto_recharge_cycle = Math.max(0, Number(patch.auto_recharge_cycle) || 0);
      }
      if (patch.customer_id) ledger.customer_id = patch.customer_id;
      const keys = Array.isArray(ledger.credited_keys) ? ledger.credited_keys : [];
      ledger.credited_keys = [...keys.filter((k) => k !== creditKey).slice(-39), creditKey];
      ledger.updated_at = new Date().toISOString();

      tx.set(
        creditRef,
        {
          uid,
          credit_usd: paymentUsd,
          bonus_usd: bonusUsd,
          created_at: new Date().toISOString(),
        },
        { merge: false }
      );
      tx.set(ref, ledger, { merge: true });
      return {
        applied: true,
        already: false,
        ledger,
        balance: roundUsd(microsToUsd(ledger.credit_balance_micros)),
        credit_usd: paymentUsd,
        bonus_usd: bonusUsd,
      };
    });
    });
  } catch (err) {
    markFirestoreDown(err);
    console.warn(
      "billing-ledger: credit txn failed — claims credit fallback:",
      err?.code,
      err?.message || err
    );
    return creditBalanceClaimsFallback({
      uid,
      creditUsd,
      creditKey,
      claims,
      patch,
      firstPayBonusUsd,
    });
  }

  // Patch payg flags only when this credit actually applied (not on replay).
  if (result.applied && !result.already) {
    try {
      const bonusPatch =
        result.bonus_usd > 0
          ? {
              sc_first_pay_bonus_at: new Date().toISOString(),
              sc_first_pay_bonus_usd: result.bonus_usd,
            }
          : {};
      await patchUserClaims(uid, (prev) => ({
        ...prev,
        sc_plan: paidPlanOrPayg(prev.sc_plan),
        sc_subscription_status: "active",
        sc_metered: false,
        sc_usage: {
          month: result.ledger.month,
          requests: result.ledger.requests,
          tokens_in: result.ledger.tokens_in,
          tokens_out: result.ledger.tokens_out,
          tokens_saved: result.ledger.tokens_saved,
          tokens_reported: result.ledger.tokens_reported,
          ...(Number(prev.sc_usage?.life_in) > 0 ? { life_in: Number(prev.sc_usage.life_in) } : {}),
          ...(Number(prev.sc_usage?.life_saved) > 0
            ? { life_saved: Number(prev.sc_usage.life_saved) }
            : {}),
          ...(prev.sc_usage?.month === result.ledger.month && prev.sc_usage?.d
            ? { d: prev.sc_usage.d }
            : {}),
        },
        sc_credit_balance_usd: roundUsd(microsToUsd(result.ledger.credit_balance_micros)),
        sc_credit_limit_usd: result.ledger.credit_limit_usd,
        sc_auto_recharge: Boolean(result.ledger.auto_recharge),
        sc_auto_recharge_cycle: Number(result.ledger.auto_recharge_cycle || 0) || 0,
        ...(result.ledger.customer_id ? { sc_customer_id: result.ledger.customer_id } : {}),
        ...bonusPatch,
      }));
    } catch (err) {
      console.warn("credit claim mirror failed:", err.message || err);
      await mirrorClaims(uid, result.ledger);
    }
  } else {
    await mirrorClaims(uid, result.ledger);
  }
  return result;
}

async function acquireRechargeLock(uid) {
  // Stripe PaymentIntent idempotency keys already dedupe charges — when Firestore
  // is down, do not block auto-recharge behind a lock we cannot write.
  const unlocked = {
    acquired: true,
    backend: "unlocked",
    async release() {},
  };
  if (!uid || !initFirebaseAdmin()) return unlocked;
  try {
    return await withFirestoreTimeout(async () => {
      const ref = db().collection("billing_locks").doc(uid);
      const now = Date.now();
      const until = now + 90_000;
      const acquired = await db().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const data = snap.exists ? snap.data() : null;
        if (data?.until && Number(data.until) > now && data.kind === "recharge") {
          return false;
        }
        tx.set(ref, { kind: "recharge", until, updated_at: new Date().toISOString() });
        return true;
      });
      return {
        acquired,
        backend: "firestore",
        async release() {
          try {
            await ref.delete();
          } catch {}
        },
      };
    }, 1200);
  } catch (err) {
    markFirestoreDown(err);
    console.warn("recharge lock failed — proceeding (Stripe idempotency):", err.message || err);
    return unlocked;
  }
}

async function markTokensReported(uid, tokensReported, claims = {}) {
  if (!uid || !initFirebaseAdmin()) return null;
  const ref = db().collection("billing").doc(uid);
  const ledger = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const next = normalizeLedger(snap.exists ? snap.data() : null, claims);
    next.tokens_reported = Math.max(Number(next.tokens_reported || 0), Number(tokensReported || 0));
    next.updated_at = new Date().toISOString();
    tx.set(ref, next, { merge: true });
    return next;
  });
  await mirrorClaims(uid, ledger);
  return ledger;
}

module.exports = {
  loadLedger,
  applyUsageAndBurn,
  lookupUsageReplay,
  sanitizeReplayResponse,
  creditBalance,
  reserveIdempotencyLease,
  releaseIdempotencyLease,
  acquireRechargeLock,
  markTokensReported,
  mirrorClaims,
  planUsageBurn,
  tokensToMicros,
  usdToMicros,
  microsToUsd,
  monthKey,
  sanitizeRequestId,
  claimsRequestId,
  computeCompressFingerprint,
  assertUsageIdempotencyMatch,
  FREE_TOKENS_PER_MONTH,
  REPLAY_TTL_MS,
  IDEMPOTENCY_LEASE_MS,
  fitCustomClaims,
  paidPlanOrPayg,
  emergencyFitCustomClaims,
  claimsByteLength,
  AUTH_CLAIMS_MAX_BYTES,
  setBillingClaims,
  patchUserClaims,
  stampOwnerClaim,
  claimsWriteHeld,
  claimsConflictToken,
};

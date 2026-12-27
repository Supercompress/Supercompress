/**
 * GET   /v1/activity?window=7&limit=50   the caller's own gateway calls, totals, budget and prices
 * PATCH /v1/limits { daily_cap_usd }     lower the caller's own daily cap (null = back to ours)
 *
 * What the dashboard's control plane pages read. 404 unless SC_CP_GATEWAY=1.
 * GET takes an API key or a dashboard session. PATCH takes a session only: a key lives inside
 * an agent, and an agent must not be able to lift the limit put on it.
 * Metadata only: no prompts, answers or key material.
 */
"use strict";

const { json, readBody, checkRateLimit, clientIp } = require("../_lib/http");
const { bearerToken, verifyUser } = require("../_lib/auth");
const { KEY_PREFIX } = require("../_lib/keys");
const { authenticateKey } = require("../_lib/firebase-key-store");
const billing = require("../_lib/cp-billing");
const { isGatewayEnabled, getProcessActivity } = require("../../services/gateway/http");
const { catalogFromEnv } = require("../../services/gateway/catalog-env");
const { normalizeCatalog } = require("../../packages/control-plane");
const { flags } = require("../../packages/control-plane/flags");

const RPM = 60;

function fail(res, status, message, code = null) {
  if (status === 429 || status === 503) res.setHeader("Retry-After", "1");
  const type = { 401: "authentication_error", 404: "not_found_error", 429: "rate_limit_error" }[status];
  return json(res, status, {
    error: { message, type: type || (status >= 500 ? "server_error" : "invalid_request_error"), code, param: null },
  });
}

async function accountId(req, { session = false } = {}) {
  const token = bearerToken(req.headers.authorization);
  if (token && String(token).startsWith(KEY_PREFIX)) {
    if (session) {
      const err = new Error("Limits can only be changed from the dashboard, not with an API key.");
      err.status = 403;
      throw err;
    }
    return (await authenticateKey(token))?.ownerUid || null;
  }
  return (await verifyUser(req)).uid;
}

/** Runs the shared checks; returns the account id, or null when it has already answered. */
async function enter(req, res, method, opts) {
  if (req.method === "OPTIONS") {
    json(res, 204, {});
    return null;
  }
  if (!isGatewayEnabled()) {
    fail(res, 404, "Not found");
    return null;
  }
  if (req.method !== method) {
    fail(res, 405, "Method not allowed");
    return null;
  }
  if (!checkRateLimit(`cpactivity:ip:${clientIp(req)}`, RPM * 2).allowed) {
    fail(res, 429, "Rate limit exceeded", "rate_limited");
    return null;
  }
  let uid;
  try {
    uid = await accountId(req, opts);
  } catch (err) {
    if (err?.status === 403) fail(res, 403, err.message, "session_required");
    else if (err?.status === 401 || err?.code === "auth/user-not-found") fail(res, 401, "Sign in again or check the API key.");
    else fail(res, 503, "Could not check the account. Retry shortly.", "auth_unavailable");
    return null;
  }
  if (!uid) {
    fail(res, 401, "Sign in again or check the API key.");
    return null;
  }
  if (!checkRateLimit(`cpactivity:uid:${uid}`, RPM).allowed) {
    fail(res, 429, "Rate limit exceeded", "rate_limited");
    return null;
  }
  return uid;
}

function budgetView(claims, env = process.env) {
  const tomorrow = new Date();
  tomorrow.setUTCHours(24, 0, 0, 0);
  return {
    spendable_usd: billing.gatewaySpendableUsd(claims),
    spent_today_usd: billing.daySpendUsd(claims),
    daily_cap_usd: billing.dailyCapUsd(claims, env),
    max_daily_cap_usd: billing.maxDailyCapUsd(claims, env),
    resets_at: tomorrow.toISOString(),
    fee_pct: Math.round(billing.gatewayFeeRate(env) * 10000) / 100,
    fee_mode: billing.gatewayFeeMode(env),
  };
}

function modelView(m) {
  return {
    id: m.id,
    provider: m.provider,
    tier: m.tier ?? null,
    context_window: m.max_context_tokens,
    capabilities: m.capabilities,
    input_usd_per_mtok: m.input_usd_per_mtok,
    cached_input_usd_per_mtok: m.cached_input_usd_per_mtok ?? null,
    cache_write_usd_per_mtok: m.cache_write_usd_per_mtok ?? null,
    output_usd_per_mtok: m.output_usd_per_mtok,
    // A prompt over the threshold is billed at these rates, all of it.
    long_context: m.long_context_threshold_tokens
      ? {
          over_tokens: m.long_context_threshold_tokens,
          input_usd_per_mtok: m.long_input_usd_per_mtok ?? m.input_usd_per_mtok,
          cached_input_usd_per_mtok: m.long_cached_input_usd_per_mtok ?? null,
          cache_write_usd_per_mtok: m.long_cache_write_usd_per_mtok ?? null,
          output_usd_per_mtok: m.long_output_usd_per_mtok ?? m.output_usd_per_mtok,
        }
      : null,
  };
}

module.exports = async function activity(req, res) {
  const uid = await enter(req, res, "GET");
  if (!uid) return;
  const q = new URL(req.url || "/", "http://localhost").searchParams;
  const data = getProcessActivity().query(uid, {
    window: q.get("window") || 7,
    limit: q.get("limit") ?? 50,
  });
  // The calls are still worth showing when the balance cannot be read.
  let budget = null;
  try {
    budget = budgetView(await billing.processCreditBilling().claims(uid));
  } catch (err) {
    console.warn("[cp] activity: budget unavailable", err?.code || err?.message);
  }
  return json(
    res,
    200,
    {
      object: "activity",
      ...data,
      budget,
      auto_routing: Boolean(flags().route),
      models: normalizeCatalog(catalogFromEnv(process.env)).models.map(modelView),
    },
    { "Cache-Control": "private, no-store" }
  );
};

module.exports.limits = async function limits(req, res) {
  const uid = await enter(req, res, "PATCH", { session: true });
  if (!uid) return;
  let body;
  try {
    body = await readBody(req, { maxBytes: 2000 });
  } catch (err) {
    return fail(res, 400, "Invalid body");
  }
  const raw = body?.daily_cap_usd;
  if (raw !== null && !(typeof raw === "number" && Number.isFinite(raw) && raw >= 0)) {
    return fail(res, 400, "daily_cap_usd must be a number of dollars, or null to clear it");
  }
  const cap = raw === null ? null : Math.round(raw * 100) / 100;
  try {
    const store = billing.processCreditBilling();
    const max = billing.maxDailyCapUsd(await store.claims(uid));
    if (cap !== null && cap > max) return fail(res, 400, `The highest daily cap on this account is $${max}.`, "cap_too_high");
    await store.patchRecord(uid, (live) => {
      const next = { ...live };
      if (cap === null) delete next.sc_cp_cap;
      else next.sc_cp_cap = cap;
      return next;
    });
    // Read again: a charge may have landed meanwhile. The cap is saved, so a failed read is not an error.
    const budget = await store.claims(uid).then(budgetView, () => null);
    return json(res, 200, { object: "limits", budget }, { "Cache-Control": "private, no-store" });
  } catch (err) {
    console.error("[cp] limits update failed", err?.code || err?.message);
    return fail(res, 503, "Could not save the limit. Retry shortly.", "billing_unavailable");
  }
};

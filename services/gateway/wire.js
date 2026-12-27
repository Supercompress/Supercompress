"use strict";

/**
 * Phase 6 wiring: Auth → Policy → Reserve → Ledger → Compress (NK/local) →
 * Route (retained sizes) → Provider (OpenAI/Anthropic/stub) → Stream → Finalize.
 *
 * Compress/provider/stores are injectable. Flags default OFF — pass explicit
 * enableLedger / enforceReserve / enableTrace / enableRouting in tests.
 */

const crypto = require("crypto");
const { createPipeline, STAGE_ORDER } = require("./pipeline");
const { fromChatCompletions, toChatCompletions } = require("./adapters/chat-completions");
const { askText, createDefaultCompressFn } = require("./compress");
const { createProvider } = require("./providers");
const { splitProviderPrefix } = require("./providers/registry");
const { catalogFromEnv, policyFromEnv } = require("./catalog-env");
const {
  createLedgerStore,
  createReservationStore,
  createMemoryDurableStore,
  createDurableLedgerStore,
  createDurableReservationStore,
  assertDurableStore,
  evaluateAdmission,
  normalizePolicy,
  traceFromCompressResult,
  flags,
  selectRoute,
  nextFallback,
  isRetryableProviderError,
  normalizeCatalog,
  priceUsage,
  maxPriceUsd,
} = require("../../packages/control-plane");
const { computeRouteEconomics, attachEconomicsToTrace } = require("../../packages/control-plane/economics");
const { classifyRequest } = require("../../packages/control-plane/request-classifier");
const { createRateLimitStore, rateLimitKey } = require("../../packages/control-plane/rate-limit");
const { createHealthTracker } = require("../../packages/control-plane/health-tracker");
const { buildRequestObs, computeCost, errorCode } = require("../../packages/control-plane/request-obs");

function loadEnterpriseAdmit() {
  try {
    return require("../../private/control-plane/enterprise/gateway-bridge").admitWithEnterprise;
  } catch {
    return null;
  }
}

/** Rough token count for every message, tool definition and image the request carries. */
function estimateInputTokens(normalized) {
  let chars = 0;
  for (const m of normalized?.messages || []) {
    if (typeof m.content === "string") chars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === "text") chars += String(part.text || "").length;
        else if (part?.type === "image_url") chars += 4 * 1600; // ~1.6K tokens per image
        else chars += JSON.stringify(part || "").length;
      }
    } else if (m.content != null) chars += JSON.stringify(m.content).length;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  if (normalized?.tools) chars += JSON.stringify(normalized.tools).length;
  return Math.ceil(chars / 4);
}

/** Most tokens an image can cost: high-resolution limits are about 4,800 on Claude. */
const HOLD_TOKENS_PER_IMAGE = 5000;

/**
 * Tokens to hold money for. The 4-characters rule is an average for prose: digits, symbols and
 * non-Latin text carry far more tokens per character, and a charge can never exceed its hold.
 */
function holdInputTokens(normalized) {
  let tokens = 0;
  const count = (value) => {
    if (value == null) return;
    const s = typeof value === "string" ? value : JSON.stringify(value) || "";
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c > 127) tokens += 1;
      else if (c === 32 || (c >= 97 && c <= 122) || (c >= 65 && c <= 90)) tokens += 0.25;
      else tokens += 0.5;
    }
  };
  for (const m of normalized?.messages || []) {
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === "text") count(String(part.text || ""));
        else if (part?.type === "image_url") tokens += HOLD_TOKENS_PER_IMAGE;
        else count(part);
      }
    } else count(m.content);
    count(m.tool_calls);
  }
  count(normalized?.tools);
  count(normalized?.params?.response_format);
  return Math.ceil(tokens);
}

/** The most a call can cost. Near a long-context threshold, assume the prompt crosses it. */
function holdPriceUsd(entry, inputTokens, outputTokens) {
  const long = Number(entry?.long_context_threshold_tokens) || 0;
  const crosses = long && inputTokens <= long && inputTokens * 1.25 > long;
  return maxPriceUsd(entry, crosses ? long + 1 : inputTokens, outputTokens);
}

/**
 * The model name that opts a request into routing. Any catalog model the client names is
 * served by that model (operator fallbacks only on provider failure), never swapped for a
 * cheaper one.
 */
const AUTO_MODEL = "auto";

/** Output tokens a hold is sized for when the client sets no max_tokens. */
const DEFAULT_OUTPUT_TOKENS = 4096;

/**
 * Idempotency keys are scoped to the tenant and key: two customers who pick the same
 * client key must never see each other's cached completion.
 */
function scopedIdempotencyKey(ctx) {
  const client = ctx.normalized?.metadata?.idempotency_key || ctx.idempotency_key;
  if (!client) return null;
  return `${ctx.auth?.org_id || "-"}:${ctx.auth?.key_id || "-"}:${client}`;
}

function createReplayCache({ max = 1000, ttlMs = 86_400_000 } = {}) {
  const map = new Map();
  return {
    get(key) {
      const row = map.get(key);
      if (!row) return null;
      if (Date.now() > row.expires) {
        map.delete(key);
        return null;
      }
      return row.value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, { value, expires: Date.now() + ttlMs });
      while (map.size > max) map.delete(map.keys().next().value);
    },
    get size() {
      return map.size;
    },
  };
}

/** JSON with object keys sorted, so field order does not change the text. */
function stableJson(value) {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
      : v
  );
}

/** Identity of a request body, ignoring the key itself: one key must mean one request. */
function requestFingerprint(normalized) {
  const { idempotency_key: _key, metadata, ...rest } = normalized?.raw || {};
  const { idempotency_key: _metaKey, ...meta } = metadata || {};
  return crypto.createHash("sha256").update(stableJson([rest, meta])).digest("hex");
}

function ephemeralRequestId() {
  return `req_${crypto.randomBytes(8).toString("hex")}`;
}

/** Fail closed when reservation is required but the money store is unhealthy. */
async function assertMoneyStoreHealthy(money) {
  if (typeof money?.ping !== "function") return;
  const health = await money.ping();
  if (!health?.ok) {
    const err = new Error("money_store_unavailable");
    err.code = "money_store_unavailable";
    throw err;
  }
}

function createWiredGateway(options = {}) {
  let ledger = options.ledger;
  let money = options.money;
  let durableStore = null;
  if (options.store) {
    assertDurableStore(options.store);
    durableStore = options.store;
    ledger = options.store.ledger;
    money = options.store.money;
  } else if (options.durableDir) {
    const path = require("path");
    const dir = String(options.durableDir);
    ledger =
      ledger ||
      createDurableLedgerStore({ path: path.join(dir, "ledger.json") });
    money =
      money ||
      createDurableReservationStore({ path: path.join(dir, "money.json") });
  }
  if (!ledger || !money) {
    const store = createMemoryDurableStore({
      ledger: ledger || createLedgerStore(),
      money: money || createReservationStore(),
      defaultBalance: options.seedBalance,
    });
    ledger = store.ledger;
    money = store.money;
  }

  const policy = normalizePolicy(
    options.policy || policyFromEnv(options.env || process.env) || { version: 1, compress_default: true }
  );
  const catalog = options.catalog
    ? normalizeCatalog(options.catalog)
    : normalizeCatalog(catalogFromEnv(options.env || process.env));
  const staticHealth = options.health || {};
  const rateLimits =
    options.rateLimits ||
    createRateLimitStore({
      windowMs: options.rateLimitWindowMs,
      clock: options.clock,
    });
  const healthTracker =
    options.healthTracker ||
    createHealthTracker({
      failureThreshold: options.healthFailureThreshold,
      successThreshold: options.healthSuccessThreshold,
      cooldownMs: options.healthCooldownMs,
      clock: options.clock,
    });
  const enforceRateLimit = options.enforceRateLimit !== false;

  const compressFn =
    options.compress ||
    createDefaultCompressFn({
      neuralKeep: options.neuralKeep,
      localCompress: options.localCompress,
      preferNeural: options.preferNeural,
    });

  const stubAllowed =
    options.allowStubFallback != null
      ? options.allowStubFallback === true
      : process.env.SC_CP_ALLOW_STUB === "1" && process.env.NODE_ENV !== "production";
  const providerFn =
    options.provider ||
    createProvider({
      catalog,
      openaiApiKey: options.openaiApiKey,
      anthropicApiKey: options.anthropicApiKey,
      fetchImpl: options.fetchImpl,
      // Never answer with the stub in production: a missing provider key is an error.
      allowStubFallback: stubAllowed,
      requireLive: options.requireLive === true || !stubAllowed,
    });

  const envFlags = flags();
  const enforceReserve = options.enforceReserve ?? envFlags.reserve;
  const enableLedger = options.enableLedger ?? envFlags.ledger;
  const enableTrace = options.enableTrace ?? envFlags.trace;
  // One wallet per tenant (org). options.walletId pins a single wallet (tests only).
  const walletFor = (ctx) => options.walletId || `wallet_${ctx.auth?.org_id || "anonymous"}`;
  const seedBalance = options.seedBalance ?? 0;
  // Prepaid-credit bridge (production): holds and charges the customer's SuperCompress credit
  // balance instead of the local money store. See api/_lib/cp-billing.js.
  const billing = options.billing || null;
  const enableRouting = options.enableRouting ?? envFlags.route;
  const enterpriseAdmit = options.enterpriseAdmit || loadEnterpriseAdmit();
  // Optional enterprise admission — only when explicitly enabled (SC_CP_ENTERPRISE or option).
  const enableEnterprise = options.enableEnterprise ?? envFlags.enterprise;
  // HTTP SSE path: defer money/ledger finalize until after the client reads ctx.stream.
  const deferStreamFinalize = options.deferStreamFinalize === true;

  function ledgerWrite(method, ...args) {
    if (!enableLedger) return null;
    return ledger[method](...args);
  }

  // Completed responses for idempotent replay: tenant-scoped keys, 24h TTL, size-capped,
  // kept out of the ledger so the ledger does not grow with every completion body.
  const replayCache = createReplayCache({
    max: Number(process.env.SC_CP_REPLAY_CACHE_MAX) || 1000,
    ttlMs: 24 * 60 * 60 * 1000,
  });

  /**
   * The one terminal write per request: the ledger row plus its observability record
   * (meta.obs). Metadata only — never prompt/response content or key material.
   */
  function finalizeRecord(ctx, patch = {}) {
    ctx.obs = buildRequestObs(ctx, { catalog, autoName: AUTO_MODEL });
    if (!enableLedger || !ctx.request_id) return null;
    const row = { latency_ms: ctx.obs.latency_ms, ...patch, meta: { ...(patch.meta || {}), obs: ctx.obs } };
    // Upstream error text can echo request content: provider failures keep only the code.
    if (row.error_class === "error" && ctx.obs.error?.code) row.error_message = ctx.obs.error.code;
    const rec = ledger.finalize(ctx.request_id, row);
    ctx.activity_row = options.activity?.record(rec) || null;
    return rec;
  }

  /**
   * True when spend was the only thing ruling a model out: it would have been viable with
   * more credit. Down, too-small or incapable models are not a payment problem.
   */
  function budgetBlocked(decision) {
    return (decision?.eligibility || []).some((e) => {
      if (e.fit) return false;
      const fatal = (e.reasons || []).filter((r) => r !== "health_degraded");
      return fatal.length > 0 && fatal.every((r) => String(r).startsWith("max_usd:"));
    });
  }

  /** 402 for a request the account's credit (or daily cap) cannot cover in the worst case. */
  function shortBalanceError(ctx) {
    const r = ctx.reservation;
    if (!r?.billing || !r.partial) return null;
    const fmt = (n) => `$${(Number(n) || 0).toFixed(4)}`;
    return {
      class: "rejected",
      status: 402,
      code: "credits_required",
      message:
        `This request can cost up to ${fmt(r.wanted_usd)} but only ${fmt(r.amount_usd)} is available ` +
        `(credit balance or daily cap). Set a lower max_tokens, pick a cheaper model, or add credits: ` +
        `https://www.supercompress.dev/dashboard#billing`,
    };
  }

  function idempotencyInProgress(ctx) {
    ctx.aborted = true;
    ctx.error = {
      class: "conflict",
      message: "idempotency_key_in_progress",
      status: 409,
      code: "idempotency_key_in_progress",
    };
    return ctx;
  }

  /** Down models are an outage (503, retry), not a request the catalog cannot serve (422). */
  function outageError(decision) {
    // Some model would have served this if it were up; others may be ruled out for good reasons.
    const down = (e) => !e.fit && e.reasons.length === 1 && e.reasons[0] === "health_down";
    if (!(decision?.eligibility || []).some(down)) return null;
    return {
      class: "error",
      status: 503,
      code: "upstream_unavailable",
      message: "The model provider is failing right now. Retry shortly.",
    };
  }

  async function releaseHold(ctx) {
    const r = ctx.reservation;
    if (!r?.id || r.state === "released" || r.state === "settled") return;
    try {
      if (r.billing) await billing.release(r.id);
      else await money.release(r.id);
      r.state = "released";
    } catch (_) {
      /* best effort; a stale hold expires with the process */
    }
  }

  // What compression saved on this call, at the routed model's list prices. Billing uses it to
  // cap the gateway fee when SC_CP_FEE_MODE=savings_cap.
  /** The output limit a model is sent: the caller's, or its own default within the hold. */
  function outputLimit(ctx, modelId) {
    if (!ctx.max_tokens_defaulted) return Number(ctx.normalized?.max_tokens) || DEFAULT_OUTPUT_TOKENS;
    const own = catalog.get?.(modelId)?.default_output_tokens || DEFAULT_OUTPUT_TOKENS;
    return Math.min(own, ctx.max_tokens_held || own);
  }

  /** The most a call to this model can cost: the prompt as sent, all of it a cache write. */
  function worstCaseUsd(ctx, modelId) {
    const entry = catalog.get?.(modelId);
    return entry ? holdPriceUsd(entry, ctx.input_tokens_hold || 0, outputLimit(ctx, modelId)) : 0;
  }

  function actualCost(ctx, requested) {
    return computeCost({
      catalog,
      requested,
      routed: ctx.model_routed,
      usage: ctx.billed_usage || ctx.provider_result?.usage || {},
      tokensSaved: ctx.compress_result?.tokens_saved,
      tokensSavedNew: ctx.compress_result?.tokens_saved_new,
    });
  }

  /** Compression savings only: this also caps the gateway fee. */
  function savedListUsd(ctx) {
    return Math.max(0, actualCost(ctx, ctx.model_routed).saved_compression_usd || 0);
  }

  async function settleHold(ctx, actualUsd) {
    const r = ctx.reservation;
    if (!r?.id) return actualUsd;
    if (r.billing) {
      const res = await billing.settle(r.id, actualUsd, {
        request_id: ctx.request_id,
        saved_list_usd: savedListUsd(ctx),
        // A charge that lands on a later retry still belongs on this request's ledger row.
        on_recovered: async (usd) => {
          ctx.actual_usd = usd;
          options.activity?.charge(ctx.auth?.org_id, ctx.activity_row, usd);
          if (!enableLedger || !ledger.get(ctx.request_id)) return;
          ledger.finalize(ctx.request_id, { actual_usd: usd });
          if (typeof ledger.flush === "function") await ledger.flush();
        },
      });
      r.state = "settled";
      return res?.charged_usd ?? actualUsd;
    }
    // Never charge past the hold: an overrun is absorbed, not pushed into a negative balance.
    const charged = Math.min(Number(actualUsd) || 0, Number(r.amount_usd) || 0);
    await money.reconcile(r.id, charged);
    r.state = "settled";
    return charged;
  }

  const stages = {
    async auth(ctx) {
      if (!ctx.auth?.key_id && !ctx.auth?.org_id) {
        ctx.aborted = true;
        ctx.error = { class: "rejected", message: "auth_required" };
        return ctx;
      }
      ctx.auth_ok = true;
      return ctx;
    },
    async admission(ctx) {
      if (enableEnterprise && typeof enterpriseAdmit === "function") {
        const ent = enterpriseAdmit({
          auth: ctx.auth,
          policy,
          normalized: ctx.normalized,
        });
        ctx.enterprise_admission = ent;
        if (ent && ent.allow === false) {
          ctx.aborted = true;
          ctx.error = {
            class: "rejected",
            message: (ent.reasons || ["enterprise_denied"]).join(","),
          };
          return ctx;
        }
      }

      // "google/gemini-3.8-flash" names the same model as "gemini-3.8-flash": accept the
      // provider prefix when it matches the catalog entry's provider, and bill the catalog id.
      if (ctx.normalized?.model && !catalog.get?.(ctx.normalized.model)) {
        const pre = splitProviderPrefix(ctx.normalized.model);
        const bare = pre ? catalog.get?.(pre.model) : null;
        if (bare && bare.provider === pre.provider) ctx.normalized.model = bare.id;
      }

      // Unknown models cannot be priced, so they cannot be billed: reject up front.
      // "auto" is the one name that is not a model: it asks the router to pick.
      const requestedEntry = catalog.get?.(ctx.normalized?.model);
      const wantsAuto = enableRouting && String(ctx.normalized?.model || "") === AUTO_MODEL;
      if (!requestedEntry && !wantsAuto) {
        ctx.aborted = true;
        ctx.error = {
          class: "invalid_request",
          message: `model_not_found: ${String(ctx.normalized?.model || "")}`,
          status: 400,
          code: "model_not_found",
        };
        return ctx;
      }
      // The gateway returns one choice. Asking the provider for more would bill every choice
      // and drop all but the first, so say no instead.
      const n = ctx.normalized?.params?.n;
      if (n != null && Number(n) !== 1) {
        ctx.aborted = true;
        ctx.error = {
          class: "invalid_request",
          message: "n must be 1: the gateway returns a single choice",
          status: 400,
          code: "unsupported_parameter",
        };
        return ctx;
      }
      // Tools a provider runs itself (web search, code execution) are billed per use on top of
      // the tokens, and the usage it reports does not show them: we could not charge for them.
      const tools = ctx.normalized?.tools;
      const ownTool = (t) => (t?.type == null ? t?.function || t?.name : t.type === "function" || t.type === "custom");
      if (Array.isArray(tools) && !tools.every(ownTool)) {
        ctx.aborted = true;
        ctx.error = {
          class: "invalid_request",
          message: "tools must be of type function: the gateway does not offer tools the provider runs itself",
          status: 400,
          code: "unsupported_parameter",
        };
        return ctx;
      }
      ctx.input_tokens_est = estimateInputTokens(ctx.normalized);
      // "auto": grade the task the person asked for (not the request size) before compression
      // touches anything, so the router can serve it from the cheapest tier that clears it.
      if (wantsAuto) {
        ctx.request_class = classifyRequest({
          messages: ctx.normalized.messages,
          tools: ctx.normalized.tools,
          tool_choice: ctx.normalized.params?.tool_choice,
          reasoning_effort: ctx.normalized.params?.reasoning_effort,
          reasoning: ctx.normalized.raw?.reasoning,
          thinking: ctx.normalized.raw?.thinking,
        });
      }
      // A request with no max_tokens is capped at the size the hold covers, so every provider
      // stops where billing does (OpenAI-compatible APIs otherwise generate without a limit).
      // Reasoning models carry a larger default in the catalog.
      // "auto" does not know its model yet: hold for the largest default any model could get,
      // then cap each attempt at its own model's default (see the provider stage).
      const defaultOut = requestedEntry
        ? requestedEntry.default_output_tokens || DEFAULT_OUTPUT_TOKENS
        : Math.max(DEFAULT_OUTPUT_TOKENS, ...catalog.models.map((m) => Number(m.default_output_tokens) || 0));
      if (ctx.normalized && !(Number(ctx.normalized.max_tokens) > 0)) {
        ctx.normalized.max_tokens = defaultOut;
        ctx.max_tokens_defaulted = true;
        ctx.max_tokens_held = defaultOut;
      }
      const outTok = Number(ctx.normalized?.max_tokens) > 0 ? Number(ctx.normalized.max_tokens) : defaultOut;
      let estimated;
      if (ctx.estimated_max_usd != null) {
        estimated = Number(ctx.estimated_max_usd);
      } else {
        // Hold the worst case before compression: the requested model's price, or the most
        // expensive model routing could pick.
        const pool = requestedEntry ? [requestedEntry] : catalog.models;
        ctx.input_tokens_hold = holdInputTokens(ctx.normalized);
        estimated = Math.max(0, ...pool.map((m) => holdPriceUsd(m, ctx.input_tokens_hold, outTok)));
        estimated = Math.max(estimated, 0.000001);
      }

      // Day spend from ledger (UTC) — closes the LiteLLM budget gap without Auth claims.
      if (
        ctx.day_spend_usd == null &&
        enableLedger &&
        policy.max_usd_per_day != null &&
        typeof ledger.list === "function"
      ) {
        const { sumDaySpendUsd } = require("../../packages/control-plane/spend");
        ctx.day_spend_usd = sumDaySpendUsd(ledger.list({}), {
          org_id: ctx.auth?.org_id,
          key_id: ctx.auth?.key_id,
        });
      }

      // RPM/TPM sliding window — reject with 429 before other admission reasons.
      // Bucket on org + key only; agent_id is client-chosen and would let a key dodge its limit.
      const rlKey = rateLimitKey({ org_id: ctx.auth?.org_id, key_id: ctx.auth?.key_id });
      const promptTokEst = ctx.input_tokens_est || 0;
      if (enforceRateLimit && (policy.rpm != null || policy.tpm != null)) {
        const rlCheck = rateLimits.check(rlKey, policy);
        ctx.rpm_used = rlCheck.rpm_used;
        ctx.tpm_used = rlCheck.tpm_used;
        if (!rlCheck.allow) {
          ctx.aborted = true;
          ctx.error = {
            class: "rejected",
            message: rlCheck.reasons.filter((r) => r !== "ok").join(",") || "rate_limited",
            status: 429,
            code: "rate_limited",
          };
          return ctx;
        }
      } else {
        const snap = rateLimits.snapshot(rlKey);
        ctx.rpm_used = ctx.rpm_used ?? snap.rpm_used;
        ctx.tpm_used = ctx.tpm_used ?? snap.tpm_used;
      }

      ctx.admission = evaluateAdmission(policy, {
        // "auto" is checked per candidate by the router (allow/deny lists apply there).
        model: wantsAuto ? null : ctx.normalized?.model,
        estimated_usd: estimated,
        rpm_used: ctx.rpm_used,
        tpm_used: ctx.tpm_used,
        day_spend_usd: ctx.day_spend_usd,
      });
      ctx.estimated_max_usd = ctx.admission.estimated_max_usd ?? estimated;
      if (!ctx.admission.allow) {
        ctx.aborted = true;
        const rateHit = ctx.admission.reasons.some(
          (r) => r === "rpm_exceeded" || r === "tpm_exceeded"
        );
        ctx.error = {
          class: "rejected",
          message: ctx.admission.reasons.join(","),
          status: rateHit ? 429 : undefined,
          ...(rateHit ? { code: "rate_limited" } : {}),
        };
        if (ctx.request_id) {
          finalizeRecord(ctx, {
            error_class: "rejected",
            error_message: ctx.error.message,
          });
        }
        return ctx;
      }

      if (enforceRateLimit && (policy.rpm != null || policy.tpm != null)) {
        const rl = rateLimits.consume(rlKey, policy, promptTokEst);
        ctx.rate_limit = rl;
        ctx.rpm_used = rl.rpm_used;
        ctx.tpm_used = rl.tpm_used;
        if (!rl.allow) {
          ctx.aborted = true;
          ctx.error = {
            class: "rejected",
            message: rl.reasons.filter((r) => r !== "ok").join(",") || "rate_limited",
            status: 429,
            code: "rate_limited",
          };
          return ctx;
        }
      }
      return ctx;
    },
    async reservation(ctx) {
      if (ctx.aborted) return ctx;

      // Idempotent replay before money — avoid re-holding a reconciled reservation.
      const idemEarly = scopedIdempotencyKey(ctx);
      if (
        enableLedger &&
        idemEarly &&
        typeof ledger.getByIdempotency === "function"
      ) {
        const prev = ledger.getByIdempotency(idemEarly);
        const cached = replayCache.get(idemEarly);
        ctx.request_fingerprint = requestFingerprint(ctx.normalized);
        if (prev && prev.status !== "finalized") return idempotencyInProgress(ctx);
        if (prev && cached && !prev.error_class && cached.fingerprint !== ctx.request_fingerprint) {
          ctx.aborted = true;
          ctx.error = {
            class: "invalid_request",
            message: "idempotency_key was already used with a different request body",
            status: 422,
            code: "idempotency_key_reused",
          };
          return ctx;
        }
        // The earlier attempt failed, or its response is no longer kept: run it again under
        // the same key. A stored failure would make every retry of a 429/5xx/402 fail too.
        if (prev && (prev.error_class || !cached)) ledger.releaseIdempotency?.(idemEarly);
        if (prev?.status === "finalized" && cached && !prev.error_class) {
          ctx.request_id = prev.id;
          ctx.openai = cached.openai;
          ctx.compression = prev.compression || undefined;
          ctx.economics = prev.meta?.economics;
          ctx.model_routed = prev.model_routed;
          ctx.actual_usd = prev.actual_usd;
          ctx.idempotent_replay = true;
          ctx._skip_to_finalize = true;
          return ctx;
        }
      }

      if (!enforceReserve && !billing) return ctx;
      const amount = Number(ctx.estimated_max_usd) || 0;
      if (!(amount > 0)) return ctx;
      if (billing) {
        try {
          const hold = await billing.hold(ctx.auth?.org_id, amount, {
            key_id: ctx.auth?.key_id,
            idempotency_key: idemEarly,
          });
          ctx.reservation = {
            id: hold.id,
            amount_usd: hold.amount_usd,
            billing: true,
            state: "held",
            // Balance or daily cap below the worst case: a model that no longer fits is a
            // payment problem (402), not a routing one.
            partial: hold.amount_usd + 1e-9 < amount,
            wanted_usd: amount,
          };
          // A partial hold (balance below the estimate) caps what routing may spend.
          ctx.estimated_max_usd = hold.amount_usd;
        } catch (err) {
          ctx.aborted = true;
          ctx.error = {
            class: "rejected",
            message: err.code || err.message || "billing_unavailable",
            status: err.status || (err.code === "billing_unavailable" ? 503 : 402),
            code: err.code,
          };
        }
        return ctx;
      }
      try {
        await assertMoneyStoreHealthy(durableStore || money);
      } catch (err) {
        ctx.aborted = true;
        ctx.error = { class: "rejected", message: err.code || "money_store_unavailable" };
        return ctx;
      }
      // One reservation per attempt: the ledger already stops duplicates, and a retry that
      // reused the client's key would get the first attempt's released reservation back.
      const idem = `${idemEarly || "auto"}_${crypto.randomBytes(8).toString("hex")}`;
      try {
        const rsv = await money.reserve(walletFor(ctx), amount, idem, seedBalance);
        ctx.reservation = rsv;
      } catch (err) {
        ctx.aborted = true;
        const code = err.code || err.message || "money_store_unavailable";
        ctx.error = {
          class: "rejected",
          message: code,
          status: /unavailable/.test(code) ? 503 : 402,
        };
      }
      return ctx;
    },
    async ledger(ctx) {
      if (ctx.idempotent_replay) return ctx;
      if (!enableLedger) {
        if (!ctx.request_id) ctx.request_id = ctx.edge_request_id || ephemeralRequestId();
        return ctx;
      }
      if (ctx.aborted && !ctx.request_id) {
        const rec = ledger.create({
          id: ctx.edge_request_id,
          org_id: ctx.auth?.org_id,
          key_id: ctx.auth?.key_id,
          agent_id: ctx.auth?.agent_id,
          project_id: ctx.normalized?.metadata?.project_id,
          // No idempotency key: a rejection must not claim the key, and create() would hand
          // back (and this would finalize) the original request still running under it.
          model_requested: ctx.normalized?.model,
        });
        ctx.request_id = rec.id;
        finalizeRecord(ctx, {
          error_class: ctx.error?.class || "rejected",
          error_message: ctx.error?.message,
        });
        return ctx;
      }
      if (ctx.aborted) return ctx;
      const idem = scopedIdempotencyKey(ctx);
      const rec = ledger.create({
        id: ctx.edge_request_id,
        org_id: ctx.auth?.org_id,
        key_id: ctx.auth?.key_id,
        agent_id: ctx.auth?.agent_id,
        project_id: ctx.normalized?.metadata?.project_id,
        idempotency_key: idem,
        model_requested: ctx.normalized?.model,
        reservation_id: ctx.reservation?.id,
        reserved_usd: ctx.reservation?.amount_usd,
      });
      if (rec.status !== "created") {
        // Lost a race: another request took this key while we waited on the hold. Its row is
        // not ours, so record this one separately and let the client retry for the replay.
        await releaseHold(ctx);
        idempotencyInProgress(ctx);
        return stages.ledger(ctx);
      }
      ctx.request_id = rec.id;
      ledgerWrite("transition", rec.id, ctx.reservation ? "reserved" : "admitted");
      return ctx;
    },
    async compress(ctx) {
      if (ctx.aborted || ctx._skip_to_finalize || ctx.idempotent_replay) return ctx;
      const scCompress = ctx.normalized?.metadata?.sc_compress;
      const wantCompress = scCompress !== false && policy.compress_default !== false;
      if (!wantCompress) {
        ctx.compression = traceFromCompressResult({
          original_tokens: 0,
          kept_tokens: 0,
          strategy: "skip",
          skip_reason: scCompress === false ? "sc_compress_false" : "compress_default_false",
        });
        ledgerWrite("transition", ctx.request_id, "compressed", { compression: ctx.compression });
        return ctx;
      }
      ctx.compress_opts = {
        include_system: policy.compress_system === true,
        min_chars: policy.compress_min_chars,
      };
      const t0 = Date.now();
      ctx = (await compressFn(ctx)) || ctx;
      ctx.timings = { ...(ctx.timings || {}), compress_ms: Date.now() - t0 };
      ledgerWrite("transition", ctx.request_id, "compressed", { compression: ctx.compression });
      return ctx;
    },
    async route(ctx) {
      if (ctx.aborted || ctx._skip_to_finalize || ctx.idempotent_replay) return ctx;

      // Size the request on everything it sends (all messages, tools, images) after
      // compression, not only the compressed blocks.
      const saved = Math.max(
        0,
        (Number(ctx.compression?.original_tokens) || 0) - (Number(ctx.compression?.retained_tokens) || 0)
      );
      const retained = estimateInputTokens(ctx.normalized);
      const original = retained + saved;
      ctx.input_tokens_sent_est = retained;
      ctx.input_tokens_hold = holdInputTokens(ctx.normalized);
      const outTokEst =
        Number(ctx.normalized?.max_tokens) > 0 ? Number(ctx.normalized.max_tokens) : undefined;
      const liveHealth = { ...staticHealth, ...healthTracker.healthMap() };

      // A named model is honoured; only "auto" lets the policy strategy choose.
      // "auto" uses complexity routing unless the operator policy turns it off.
      const isAuto = String(ctx.normalized?.model || "") === AUTO_MODEL;
      const routingOverride = !isAuto
        ? { strategy: "fixed" }
        : { complexity_routing: policy.routing?.complexity_routing !== false };
      const requestClass = isAuto ? ctx.request_class || null : null;
      const requireCaps = [
        ...new Set([
          ...(ctx.require_capabilities || policy.routing?.require_capabilities || []),
          ...(requestClass?.required_capabilities || []),
        ]),
      ];

      // Always compute compress→route economics (moat proof), even if routing is passthrough.
      const economics = computeRouteEconomics({
        routing: routingOverride,
        original_tokens: original,
        retained_tokens: retained,
        requested_model: ctx.normalized?.model,
        policy,
        catalog: catalog.models,
        health: liveHealth,
        require_capabilities: requireCaps,
        request_tier: requestClass?.tier,
        max_usd_per_request: ctx.estimated_max_usd ?? policy.max_usd_per_request,
        output_tokens_est: outTokEst,
      });
      ctx.economics = economics;

      if (!enableRouting) {
        ctx.model_routed = ctx.normalized?.model;
        ctx.route_decision = {
          model: ctx.model_routed,
          provider: catalog.get?.(ctx.model_routed)?.provider || null,
          strategy: "passthrough",
          reason: "route_flag_off",
          allow: true,
          retained_tokens: retained,
          fallback_chain: [ctx.model_routed],
          fallback_index: 0,
          max_retries: 0,
          eligibility: [],
        };
        if (ctx.compression) {
          ctx.compression = attachEconomicsToTrace(
            {
              ...ctx.compression,
              meta: {
                ...(ctx.compression.meta || {}),
                route_reason: "route_flag_off",
                route_strategy: "passthrough",
              },
            },
            economics
          );
        }
        ledgerWrite("transition", ctx.request_id, "routed", { model_routed: ctx.model_routed });
        return ctx;
      }

      // Post-compress retained size — never pre-compress estimate.
      const decision = selectRoute({
        requested_model: ctx.normalized?.model,
        routing: routingOverride,
        retained_tokens: retained,
        policy,
        catalog: catalog.models,
        health: liveHealth,
        require_capabilities: requireCaps,
        request_tier: requestClass?.tier,
        max_usd_per_request: ctx.estimated_max_usd ?? policy.max_usd_per_request,
        output_tokens_est: outTokEst,
      });
      if (requestClass) {
        decision.request_class = {
          tier: requestClass.tier,
          difficulty: requestClass.difficulty,
          category: requestClass.category,
          reasons: requestClass.reasons,
        };
      }
      ctx.route_decision = decision;

      if (ctx.compression) {
        ctx.compression = attachEconomicsToTrace(
          {
            ...ctx.compression,
            model_eligibility: decision.eligibility.filter((e) => e.fit).map((e) => e.model),
            meta: {
              ...(ctx.compression.meta || {}),
              route_reason: decision.reason,
              route_strategy: decision.strategy,
              ...(requestClass
                ? { route_request_tier: requestClass.tier, route_category: requestClass.category, route_band_tier: decision.band_tier }
                : {}),
            },
          },
          economics
        );
      }

      if (!decision.allow || !decision.model) {
        ctx.aborted = true;
        ctx.error =
          (budgetBlocked(decision) && shortBalanceError(ctx)) ||
          outageError(decision) ||
          decision.error || { class: "rejected", message: "no_viable_model" };
        await releaseHold(ctx);
        finalizeRecord(ctx, {
          error_class: ctx.error.class,
          error_message: ctx.error.message,
          compression: ctx.compression,
        });
        return ctx;
      }

      // Post-compress spend gate: stop before the provider if the call may not fit its cap.
      // The hold can be smaller than asked for (short balance, daily cap), so check it against
      // the cache-write price too: we pay whatever the call costs above it.
      const postUsd = worstCaseUsd(ctx, decision.model);
      const cap = Number(ctx.reservation?.amount_usd ?? ctx.estimated_max_usd ?? policy.max_usd_per_request ?? Infinity);
      if (postUsd > cap + 1e-9) {
        ctx.aborted = true;
        ctx.error = shortBalanceError(ctx) || {
          class: "rejected",
          message: `post_compress_usd:${postUsd}>${cap}`,
          code: "over_budget_after_compress",
        };
        await releaseHold(ctx);
        finalizeRecord(ctx, {
          error_class: "rejected",
          error_message: ctx.error.message,
          compression: ctx.compression,
          model_routed: decision.model,
        });
        return ctx;
      }

      ctx.model_routed = decision.model;
      ledgerWrite("transition", ctx.request_id, "routed", {
        model_routed: ctx.model_routed,
        compression: ctx.compression,
      });
      return ctx;
    },
    async provider(ctx) {
      if (ctx.aborted || ctx.idempotent_replay || ctx._skip_to_finalize) return ctx;
      let decision = ctx.route_decision;
      if (enableRouting && decision?.fallback_chain?.length > 1) {
        // Leave out fallbacks that may not fit the cap, so a cheaper one after them is tried.
        const cap = Number(ctx.reservation?.amount_usd ?? policy.max_usd_per_request ?? Infinity);
        decision = {
          ...decision,
          fallback_chain: decision.fallback_chain.filter((id, i) => i === 0 || worstCaseUsd(ctx, id) <= cap + 1e-9),
        };
      }
      const maxAttempts =
        enableRouting && decision?.fallback_chain?.length
          ? Math.min(decision.fallback_chain.length, (decision.max_retries ?? 0) + 1)
          : 1;

      let lastErr = null;
      ctx.attempts = ctx.attempts || [];
      ctx.timings = ctx.timings || {};
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const step =
          enableRouting && decision ? nextFallback(decision, attempt) : null;
        if (enableRouting && decision && !step) break;
        if (step) {
          ctx.model_routed = step.model;
          ctx.route_decision = step;
        }
        if (ctx.max_tokens_defaulted && ctx.normalized) {
          // No client cap: each model gets its own default (16k for reasoning models), never
          // more than the hold was sized for.
          ctx.normalized.max_tokens = outputLimit(ctx, ctx.model_routed);
        }

        const providerName =
          step?.provider ||
          catalog.get?.(ctx.model_routed)?.provider ||
          "unknown";

        ledgerWrite("transition", ctx.request_id, "attempted", {
          provider: providerName,
          model_routed: ctx.model_routed,
          attempt,
        });

        const attemptStart = Date.now();
        ctx.timings.provider_start_ms = attemptStart;
        try {
          ctx = (await providerFn(ctx)) || ctx;
          ctx.provider_name = ctx.provider_result?.provider || providerName;
          // Non-stream: the full provider call. Streams overwrite this when the body ends.
          ctx.timings.provider_ms = Date.now() - attemptStart;
          ctx.attempts.push({
            attempt,
            provider: ctx.provider_name,
            model: ctx.model_routed,
            status: "ok",
            ms: ctx.timings.provider_ms,
          });
          if (ctx.model_routed) healthTracker.recordSuccess(ctx.model_routed);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          ctx.timings.provider_ms = Date.now() - attemptStart;
          ctx.attempts.push({
            attempt,
            provider: providerName,
            model: ctx.model_routed,
            status: "error",
            http_status: Number(err?.status) || null,
            code: errorCode({ class: "error", message: err?.message, code: err?.code, status: err?.status }),
            ms: ctx.timings.provider_ms,
          });
          // Only provider-side failures (429/5xx/timeouts) count against a model's health;
          // one tenant's bad requests must not take a model down for everyone.
          if (ctx.model_routed && isRetryableProviderError(err)) {
            healthTracker.recordFailure(ctx.model_routed);
          }
          const retryable = enableRouting && isRetryableProviderError(err);
          if (!retryable || attempt >= maxAttempts - 1) {
            ctx.aborted = true;
            ctx.error = { class: "error", message: err.message, status: err.status, code: err.code };
            await releaseHold(ctx);
            finalizeRecord(ctx, {
              error_class: "error",
              error_message: err.message,
              compression: ctx.compression,
              model_routed: ctx.model_routed,
              provider: providerName,
            });
            return ctx;
          }
        }
      }
      if (lastErr && !ctx.aborted) {
        ctx.aborted = true;
        ctx.error = { class: "error", message: lastErr.message };
      }
      return ctx;
    },
    async stream(ctx) {
      if (ctx.aborted || ctx.idempotent_replay || ctx._skip_to_finalize) return ctx;
      const wantStream = ctx.normalized?.stream === true;
      const upstream = ctx.provider_result?.stream;
      if (
        wantStream &&
        upstream &&
        typeof upstream[Symbol.asyncIterator] === "function"
      ) {
        // First-class streaming: single shared consumer of upstream. Pieces are
        // { content?, tool_calls? } deltas (strings from older providers are wrapped).
        // HTTP iterates ctx.stream as chunks arrive; finalize drains if unread.
        let acc = "";
        ctx.stream_chars = 0;
        const gen = (async function* () {
          let completed = false;
          let failed = false;
          try {
            for await (const raw of upstream) {
              const piece = typeof raw === "string" ? { content: raw } : raw || {};
              if (ctx.timings && ctx.timings.ttft_ms == null && (piece.content || piece.tool_calls)) {
                ctx.timings.ttft_ms = Date.now() - (ctx.started_at_ms || Date.now());
              }
              if (piece.content) {
                acc += piece.content;
                ctx.stream_chars += piece.content.length;
              }
              if (piece.tool_calls) ctx.stream_chars += JSON.stringify(piece.tool_calls).length;
              yield piece;
            }
            completed = true;
          } catch (err) {
            // A stream that dies mid-way is a failed request, not a success.
            failed = true;
            ctx.stream_error = err;
            throw err;
          } finally {
            ctx._stream_drained = true;
            // The consumer stopped reading (client went away) before the upstream finished.
            if (!completed && !failed) ctx.stream_cancelled = true;
            if (ctx.timings?.provider_start_ms) ctx.timings.provider_ms = Date.now() - ctx.timings.provider_start_ms;
          }
          const out = ctx.provider_result.output;
          if (!out || typeof out !== "object" || !out.content) {
            ctx.provider_result.output = { ...(out && typeof out === "object" ? out : {}), content: acc };
          }
        })();
        ctx.stream = gen;
        ctx.drainStream = async () => {
          if (ctx._stream_drained) {
            return ctx.provider_result?.output?.content || acc;
          }
          for await (const _piece of gen) {
            /* accumulate inside generator */
          }
          return ctx.provider_result?.output?.content || acc;
        };
      } else {
        const out = ctx.provider_result?.output;
        const text = typeof out === "string" ? out : out?.content || "";
        if (wantStream) {
          const toolCalls = out && typeof out === "object" ? out.tool_calls : null;
          ctx.stream = (async function* () {
            const piece = {};
            if (text) piece.content = text;
            if (toolCalls?.length) {
              piece.tool_calls = toolCalls.map((tc, index) => ({ index, ...tc }));
            }
            if (piece.content || piece.tool_calls) yield piece;
          })();
          ctx._stream_drained = true;
        } else {
          ctx.stream = null;
          ctx._stream_drained = true;
        }
      }
      ledgerWrite("transition", ctx.request_id, "streamed");
      return ctx;
    },
    async finalize(ctx) {
      if (ctx.idempotent_replay && ctx.openai) {
        return ctx;
      }
      if (
        deferStreamFinalize &&
        ctx.normalized?.stream &&
        !ctx.force_finalize &&
        !ctx.aborted
      ) {
        ctx._deferred_finalize = true;
        return ctx;
      }
      // Non-HTTP callers may never read ctx.stream — drain so output/usage finalize.
      if (ctx.drainStream && !ctx._stream_drained) {
        try {
          await ctx.drainStream();
        } catch (err) {
          ctx.stream_error = ctx.stream_error || err;
        }
      }
      if (ctx.stream_cancelled && !ctx.stream_error && !ctx.aborted) {
        ctx.stream_error = Object.assign(new Error("client_closed_request"), {
          status: 499,
          code: "client_closed_request",
        });
      }
      if (ctx.stream_error && !ctx.aborted) {
        ctx.aborted = true;
        ctx.error = {
          class: "error",
          message: ctx.stream_error.message || "upstream_stream_error",
          status: ctx.stream_error.status || 502,
          code: ctx.stream_error.code,
        };
        if (ctx.model_routed && isRetryableProviderError(ctx.stream_error)) {
          healthTracker.recordFailure(ctx.model_routed);
        }
      }
      if (enableLedger && ctx.request_id && ledger.get(ctx.request_id)?.status === "finalized") {
        return ctx;
      }
      const started = ctx.started_at_ms || Date.now();
      const latency = Date.now() - started;
      const providerName =
        ctx.provider_name ||
        ctx.provider_result?.provider ||
        catalog.get?.(ctx.model_routed)?.provider ||
        "unknown";

      if (ctx.aborted) {
        // The client walked away mid-stream: the provider still bills every token it
        // generated, so the caller pays list price for what it used (usage seen so far,
        // estimated where the stream ended early), never more than the hold. The same goes for
        // text delivered before our own time limit cut a stream off. Upstream failures stay
        // free: the caller got a broken answer.
        const code = errorCode(ctx.error);
        if (
          (code === "client_closed_request" || (code === "upstream_timeout" && ctx.stream_chars > 0)) &&
          ctx.reservation?.id &&
          ctx.reservation.state === "held" &&
          (ctx.attempts || []).length > 0
        ) {
          const usedUsd = Number(buildRequestObs(ctx, { catalog, autoName: AUTO_MODEL }).cost?.list_usd) || 0;
          const want = Math.min(usedUsd, Number(ctx.reservation.amount_usd) || usedUsd);
          if (want > 0) {
            try {
              ctx.actual_usd = await settleHold(ctx, want);
            } catch (err) {
              // Logged with the list-price amount so it can be reconciled by hand (CP_RUNBOOK).
              console.error("[cp] settle failed", ctx.request_id, `list_usd=${want}`, err?.code || err?.message);
              ctx.billing_error = err?.code || err?.message || "settle_failed";
            }
          }
        }
        await releaseHold(ctx);
        if (ctx.request_id) {
          finalizeRecord(ctx, {
            error_class: ctx.error?.class || "error",
            error_message: ctx.error?.message,
            latency_ms: latency,
            compression: enableTrace ? ctx.compression : undefined,
            provider: providerName,
            ...(Number(ctx.actual_usd) > 0 ? { actual_usd: ctx.actual_usd } : {}),
          });
        }
        return ctx;
      }

      const usage = ctx.provider_result?.usage || {};
      let actual = ctx.actual_usd != null ? Number(ctx.actual_usd) : null;
      if (actual == null) {
        const entry = catalog.get?.(ctx.model_routed);
        if (entry) {
          // A side the provider did not report is priced from what was sent and received. The
          // routed estimate assumes max_tokens of output, thousands of times too much.
          if (!(usage.input_tokens > 0) || !(usage.output_tokens > 0)) {
            ctx.billed_usage = {
              ...usage,
              input_tokens: usage.input_tokens > 0 ? usage.input_tokens : ctx.input_tokens_sent_est || 0,
              output_tokens: usage.output_tokens > 0 ? usage.output_tokens : Math.ceil(outputChars(ctx) / 4),
            };
          }
          actual = priceUsage(entry, ctx.billed_usage || usage);
        } else {
          // Not in the catalog, so there is no price: fall back to the routed estimate.
          actual = Number(ctx.route_decision?.estimated_usd) || Number(ctx.reservation?.amount_usd) || 0;
        }
      }

      try {
        actual = await settleHold(ctx, actual);
      } catch (err) {
        // The provider already answered; record the miss for reconciliation, still respond.
        console.error("[cp] settle failed", ctx.request_id, `list_usd=${actual}`, err?.code || err?.message);
        ctx.billing_error = err?.code || err?.message || "settle_failed";
        actual = undefined; // nothing is known to be charged; a later retry fills it in
      }
      // The estimate made before the call priced every saved token as new input. The provider's
      // report says how much of the prompt was a cheap cache read: use that instead.
      if (Number(usage.cached_input_tokens) > 0 && ctx.economics) {
        // Against the model the uncompressed request would have used, which can be a dearer one.
        const without = ctx.economics.without_compress?.model || ctx.model_routed;
        const saved = Math.max(0, actualCost(ctx, without).saved_total_usd || 0);
        ctx.economics = { ...ctx.economics, dollars_saved_est: saved };
        if (ctx.compression) ctx.compression = attachEconomicsToTrace(ctx.compression, ctx.economics);
      }
      const response = {
        id: `chatcmpl-${ctx.request_id || "x"}`,
        model: ctx.provider_result?.model || ctx.model_routed,
        output: ctx.provider_result?.output || { content: "" },
        usage: ctx.provider_result?.usage,
        finish_reason: ctx.provider_result?.finish_reason || undefined,
        created: Math.floor((ctx.started_at_ms || Date.now()) / 1000),
        compression: enableTrace ? ctx.compression : undefined,
        economics: enableTrace ? ctx.economics : undefined,
        request_id: enableLedger ? ctx.request_id : undefined,
      };
      ctx.response = response;
      ctx.openai = toChatCompletions(response);
      if (enableTrace && ctx.economics) {
        ctx.openai.sc_economics = ctx.economics;
      }
      if (enableTrace && ctx.compression) {
        ctx.openai.sc_compression_trace = ctx.compression;
      }
      ctx.actual_usd = actual;
      const idem = scopedIdempotencyKey(ctx);
      if (idem) {
        replayCache.set(idem, {
          openai: ctx.openai,
          fingerprint: ctx.request_fingerprint || requestFingerprint(ctx.normalized),
        });
      }
      finalizeRecord(ctx, {
        actual_usd: actual,
        latency_ms: latency,
        model_routed: ctx.model_routed,
        provider: providerName,
        compression: ctx.compression,
        meta: {
          economics: ctx.economics,
          ...(ctx.billing_error ? { charge_pending: true } : {}),
        },
      });
      if (typeof ledger.flush === "function") {
        try {
          await ledger.flush();
        } catch (_) {
          /* best-effort durable ledger flush */
        }
      }
      return ctx;
    },
  };

  const pipeline = createPipeline(stages);

  async function handleChatCompletions(body, auth = {}, extra = {}) {
    const normalized = fromChatCompletions(body, auth);
    const initial = {
      auth,
      normalized,
      user_ask: extractAsk(normalized),
      context: extractContext(normalized),
      idempotency_key: normalized.metadata?.idempotency_key,
      // Tests may pin the hold; otherwise admission prices it from the catalog.
      estimated_max_usd: options.estimated_max_usd,
      abort_signal: extra.abort_signal,
      edge_request_id: extra.request_id,
      started_at_ms: Date.now(),
      flags: flags(),
    };
    try {
      return await pipeline.run(initial);
    } catch (err) {
      // An unexpected throw must not strand the customer's hold or leave the row (and its
      // idempotency key) in flight forever.
      const ctx = err?.pipeline_ctx;
      if (ctx) {
        await releaseHold(ctx);
        ctx.aborted = true;
        ctx.error = { class: "error", message: "gateway_error", status: 500, code: "gateway_error" };
        try {
          finalizeRecord(ctx, { error_class: "error", error_message: "gateway_error" });
        } catch (_) {
          /* the original error is the one worth reporting */
        }
      }
      throw err;
    }
  }

  async function finalizeDeferred(ctx) {
    if (!ctx) return ctx;
    ctx.force_finalize = true;
    ctx._deferred_finalize = false;
    return stages.finalize(ctx);
  }

  return {
    handleChatCompletions,
    finalizeDeferred,
    pipeline,
    ledger,
    money,
    catalog,
    rateLimits,
    healthTracker,
    replayCache,
    STAGE_ORDER,
  };
}

/** Characters of output the provider returned: streamed so far, or the whole answer. */
function outputChars(ctx) {
  if (ctx.stream_chars > 0) return ctx.stream_chars;
  const out = ctx.provider_result?.output;
  const text = typeof out === "string" ? out : out?.content || "";
  return text.length + (out?.tool_calls?.length ? JSON.stringify(out.tool_calls).length : 0);
}

function extractAsk(normalized) {
  const msgs = normalized?.messages || [];
  return askText(msgs.findLast((m) => m.role === "user"));
}

function extractContext(normalized) {
  const msgs = normalized?.messages || [];
  const systems = msgs.filter((m) => m.role === "system").map((m) => m.content).filter((c) => typeof c === "string");
  return systems.join("\n");
}

module.exports = {
  AUTO_MODEL,
  createWiredGateway,
  STAGE_ORDER,
  fromChatCompletions,
  toChatCompletions,
};

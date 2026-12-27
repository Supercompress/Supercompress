/**
 * POST /api/v1/compress
 * Authenticated compression endpoint.
 * Rate-limited: 90 requests/min per API key + monthly plan token limit.
 */
const { json, jsonWithRateLimit, checkRateLimit, clientIp, readBody } = require("../_lib/http");
const { enforceRateLimits } = require("../_lib/rate-limit-durable");
const { bearerToken } = require("../_lib/auth");
const { KEY_PREFIX } = require("../_lib/keys");
const { authenticateKey, recordUsage } = require("../_lib/firebase-key-store");
const { compress, compressAdaptive, compressCCR, storeCcrBlocks, wrapCompressedForCache, fastEngineEnabled } = require("../_lib/engine");
const { enforceCompressionSafety } = require("../_lib/compression-safety");
const { attachCompressionQuota } = require("../_lib/compression-quota");
const {
  FREE_TOKENS_PER_MONTH,
  freeAllowance,
  isPaygEnabled,
  isComped,
  isLegacyMetered,
  isCreditWallet,
  attemptAutoRecharge,
  roundUsd,
} = require("../_lib/stripe");
const crypto = require("crypto");
const { DUMP_KEEP_RATIO, isGenericQuery, assessResult } = require("../_lib/compress-safety");
const {
  sanitizeRequestId,
  computeCompressFingerprint,
  lookupUsageReplay,
  assertUsageIdempotencyMatch,
  reserveIdempotencyLease,
  releaseIdempotencyLease,
} = require("../_lib/billing-ledger");

const V1_RPM = 90; // per API key (in-memory fast path)
const V1_IP_HOURLY = 600; // durable per-IP ceiling (stops stolen-key / fan-out abuse)

/**
 * Client Idempotency-Key only — never X-Request-Id (tracing ≠ billing semantics).
 */
function resolveClientIdempotencyKey(req, body) {
  return (
    sanitizeRequestId(req.headers["idempotency-key"]) ||
    sanitizeRequestId(req.headers["x-idempotency-key"]) ||
    sanitizeRequestId(body?.idempotency_key) ||
    sanitizeRequestId(body?.request_id) ||
    null
  );
}

/**
 * Free accounts hard-stop at the monthly free allowance (1M).
 * Legacy metered / comped PAYG may exceed freely.
 * Credit-wallet PAYG may exceed free only while prepaid balance > 0 (or auto-recharge succeeds).
 * Never fail-open for free users — billing down ⇒ 503, not free compress.
 */
async function enforceUsageLimit(owner) {
  const claims = owner.customClaims || {};
  const planId = claims.sc_plan || "free";

  if (isComped(claims) || isLegacyMetered(claims)) return;
  if (isPaygEnabled(planId) && !isCreditWallet(claims) && claims.sc_credit_balance_usd == null) {
    // Transition: treat as credit wallet with 0 balance until top-up
  }

  const month = new Date().toISOString().slice(0, 7);
  const claimUsage = claims.sc_usage?.month === month ? claims.sc_usage : {};
  const claimUsed = Number(claimUsage.tokens_in || 0);
  const freeCap = freeAllowance(claims);
  const freeUser = !isPaygEnabled(planId) && !isCreditWallet(claims);
  const upgradeUrl = "https://www.supercompress.dev/dashboard#billing";

  const notifyIfPowerUser = (used) => {
    try {
      const { schedulePowerUserEmail } = require("../_lib/power-user");
      schedulePowerUserEmail({
        uid: owner.uid,
        email: owner.email || "",
        displayName: owner.displayName || "",
        prevTokens: used,
        nextTokens: used,
        tokensSaved: Number(claimUsage.tokens_saved || 0),
        requests: Number(claimUsage.requests || 0),
        source: "paywall",
        claims,
      });
    } catch (err) {
      console.warn("power-user email skipped:", err.message || err);
    }
  };

  const throwFreePaywall = (tokensUsedThisPeriod) => {
    const proPlan = require("../_lib/pro-plan");
    if (proPlan.requiresProTrial(claims)) {
      // New account after the paywall: no free allowance, no "you're paused" email.
      const err = new Error(
        `PAYWALL: Start your 7-day free trial of SuperCompress Pro to compress. ${upgradeUrl}`
      );
      err.status = 402;
      err.code = "free_quota_exhausted";
      err.paywall = true;
      err.payload = {
        ok: false,
        paywall: true,
        code: "free_quota_exhausted",
        reason: "trial_required",
        title: "Start your 7-day free trial",
        detail: "SuperCompress Pro includes 100M compressed tokens a month. Free for 7 days, then it renews monthly. Cancel anytime in Billing.",
        tokens_used: tokensUsedThisPeriod,
        free_tokens: 0,
        price: "$10/mo after trial",
        cta: "Start free trial",
        upgrade_url: upgradeUrl,
        action: "open_billing",
      };
      throw err;
    }
    if (proPlan.isProActive(claims)) {
      const err = new Error(
        `PAYWALL: Pro's included tokens are used for this month. Add credits to keep compressing at $0.10 per 1M. ${upgradeUrl}`
      );
      err.status = 402;
      err.code = "free_quota_exhausted";
      err.paywall = true;
      err.payload = {
        ok: false,
        paywall: true,
        code: "free_quota_exhausted",
        reason: "pro_included_used",
        title: "Pro tokens used for this month",
        detail: "Add prepaid credits to keep compressing at $0.10 per 1M tokens.",
        tokens_used: tokensUsedThisPeriod,
        free_tokens: freeCap,
        price: "$0.10 / 1M tokens",
        cta: "Add credits",
        upgrade_url: upgradeUrl,
        action: "open_billing",
      };
      throw err;
    }
    notifyIfPowerUser(tokensUsedThisPeriod);
    try {
      // Once-per-month "you're paused, add credits" email — the power-user
      // congrats above only ever fires once, so capped users in later months
      // would otherwise get 402s with no notification.
      const { scheduleQuotaExhaustedEmail } = require("../_lib/quota-mail");
      scheduleQuotaExhaustedEmail({
        uid: owner.uid,
        email: owner.email || "",
        displayName: owner.displayName || "",
        tokensUsed: tokensUsedThisPeriod,
        freeTokens: freeCap,
        claims,
      });
    } catch (err) {
      console.warn("quota-exhausted email skipped:", err.message || err);
    }
    const usedM = (tokensUsedThisPeriod / 1_000_000).toFixed(2);
    const freeM = (freeCap / 1_000_000).toFixed(freeCap % 1_000_000 === 0 ? 0 : 1);
    const err = new Error(
      `PAYWALL: Free ${freeM}M tokens used (${usedM}M this month). Compression is paused. Add credits to unlock — $0.10 per 1M tokens after free (min $10 load). ${upgradeUrl}`
    );
    err.status = 402;
    err.code = "free_quota_exhausted";
    err.paywall = true;
    err.payload = {
      ok: false,
      paywall: true,
      code: "free_quota_exhausted",
      title: "Free allowance used — unlock to keep compressing",
      detail: `You've used your free ${freeM}M tokens this month (${usedM}M so far). Compression is paused until you add credits.`,
      tokens_used: tokensUsedThisPeriod,
      free_tokens: freeCap,
      price: "$0.10 / 1M tokens after free",
      cta: "Add credits now",
      upgrade_url: upgradeUrl,
      action: "open_billing",
    };
    throw err;
  };

  // Claims-first: block free users at/over the free cap without waiting on Firestore.
  if (freeUser && claimUsed >= freeCap) {
    throwFreePaywall(claimUsed);
  }

  const { loadLedger, microsToUsd } = require("../_lib/billing-ledger");
  let ledger;
  try {
    ledger = await loadLedger(owner.uid, claims);
  } catch (err) {
    if (freeUser && claimUsed >= freeCap) throwFreePaywall(claimUsed);
    // Never fail-open: free compress while billing is down is how people blow past 5M.
    const e = new Error("Billing unavailable — try again shortly.");
    e.status = 503;
    e.code = "billing_unavailable";
    throw e;
  }
  const tokensUsedThisPeriod = Number(ledger.tokens_in || 0);

  if (tokensUsedThisPeriod < freeCap) return;

  // Past free allowance
  if (freeUser) {
    throwFreePaywall(tokensUsedThisPeriod);
  }

  let balance = roundUsd(
    microsToUsd(ledger.credit_balance_micros) || claims.sc_credit_balance_usd || 0
  );
  // Model calls through the gateway spend the same credit; its record says how much is gone.
  if (balance > 0) {
    const { readGatewayRecord, spentUsd } = require("../_lib/gateway-spend");
    balance = roundUsd(balance - spentUsd(await readGatewayRecord(owner.uid)));
  }
  if (balance > 0) return;

  const { isAutoRechargeEnabled } = require("../_lib/stripe");
  if (isAutoRechargeEnabled(claims, ledger)) {
    const recharge = await attemptAutoRecharge(owner);
    // The balance after the credit landed: owner's claims were read before it.
    if (recharge.ok && Number(recharge.balance) > 0) return;
    if (recharge.checkoutUrl) {
      const india = recharge.error === "india_requires_checkout";
      const err = new Error(
        `PAYWALL: Auto-recharge needs a one-tap Checkout confirm. ${recharge.checkoutUrl}`
      );
      err.status = 402;
      err.code = "credits_exhausted";
      err.paywall = true;
      err.payload = {
        ok: false,
        paywall: true,
        code: india ? "india_requires_checkout" : "recharge_requires_checkout",
        title: "Confirm recharge to resume",
        detail: india
          ? "Your card requires an on-session confirm for prepaid top-ups (India RBI rules). Open Checkout to add credits — takes ~10 seconds."
          : "Auto-recharge could not finish silently (bank confirm / card issue). Open Checkout to add credits and keep compressing.",
        credit_balance_usd: 0,
        price: "$0.10 / 1M tokens",
        cta: "Confirm recharge",
        upgrade_url: recharge.checkoutUrl,
        checkout_url: recharge.checkoutUrl,
        action: "open_checkout",
        recharge_error: recharge.error || null,
      };
      throw err;
    }
  }

  const err = new Error(
    `PAYWALL: Prepaid balance is $0. Top up credits to resume compression. ${upgradeUrl}`
  );
  err.status = 402;
  err.code = "credits_exhausted";
  err.paywall = true;
  err.payload = {
    ok: false,
    paywall: true,
    code: "credits_exhausted",
    title: "Credits empty — top up to resume",
    detail: "Your prepaid SuperCompress balance is $0. Add credits or turn on auto-recharge to keep compressing.",
    credit_balance_usd: 0,
    price: "$0.10 / 1M tokens",
    cta: "Top up credits",
    upgrade_url: upgradeUrl,
    action: "open_billing",
  };
  throw err;
}

/** Soft deadline so Firestore/Stripe side-effects don't push past Vercel maxDuration. */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label || "operation"} timed out after ${ms}ms`);
      err.code = "timeout";
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function stripRetrieveMarkers(text) {
  return String(text || "")
    .replace(/\[SC-Retrieve:\s*[^\]]+\]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});
  // Compression is POST-only — never accept API keys or context in query strings.
  // Scanner GETs must not inflate Vercel Observability error rate.
  if (req.method === "GET") {
    return json(res, 405, {
      detail: "Use POST /api/v1/compress with X-API-Key (or Authorization: Bearer). Query-string keys/context are not supported.",
      allow: "POST",
    });
  }
  if (req.method !== "POST") {
    return json(res, 405, { detail: "Method not allowed", allow: "POST" });
  }

  const requestStarted = Date.now();
  // Leave headroom under function maxDuration (180s for this route) for response flush.
  // Neural Keep on CPU can take ~45–90s; keep budget above SC_NEURAL_KEEP_TIMEOUT_MS.
  const HARD_BUDGET_MS = 150_000;
  let requestId = null;
  let leaseHeld = false;
  let leaseOwnerUid = null;

  try {
    const raw = req.headers["x-api-key"] || bearerToken(req.headers.authorization);
    if (!raw || !raw.startsWith(KEY_PREFIX)) {
      return json(res, 401, { detail: "Missing or invalid API key" });
    }

    // Parse body early so Idempotency-Key can come from JSON when header omitted.
    const body = readBody(req);
    const clientIdem = resolveClientIdempotencyKey(req, body);
    requestId = clientIdem || crypto.randomUUID();
    // Bind billing idempotency to a server-side payload fingerprint.
    const fingerprint = computeCompressFingerprint(body);

    // ── Rate limit: fast per-key + durable per-IP hourly ceiling ──
    const keyPrefix = raw.slice(0, 24);
    const ip = clientIp(req);
    const rlMem = checkRateLimit(`v1:${keyPrefix}`, V1_RPM);
    if (!rlMem.allowed) {
      return jsonWithRateLimit(res, 429, {
        detail: `Rate limit exceeded (${V1_RPM} requests/minute per key). Reduce request frequency or contact support.`,
        retry_after_seconds: Math.max(1, Math.ceil((rlMem.resetMs - Date.now()) / 1000)),
        request_id: requestId,
      }, rlMem);
    }
    // True retry = same Idempotency-Key AND same payload fingerprint → one durable hit.
    // Reused idempotency key with a different body must consume another slot.
    const rateHitId = clientIdem
      ? crypto.createHash("sha256").update(`${clientIdem}:${fingerprint}`).digest("hex").slice(0, 40)
      : undefined;
    let rl;
    try {
      rl = await withTimeout(
        enforceRateLimits(
          [{ key: `v1ip:h:${ip}`, max: V1_IP_HOURLY, windowMs: 60 * 60_000 }],
          { requestId: rateHitId }
        ),
        2000,
        "rate_limit"
      );
    } catch (err) {
      console.warn("durable rate limit timed out; using in-memory hourly IP:", err.message || err);
      rl = { backend: "firestore-unavailable", error: err.message || "timeout", allowed: true };
    }
    // Firestore durable RL is preferred, but must never hard-down compress when
    // Cloud Firestore is disabled/timeout — fall back to in-memory hourly IP.
    if (rl.backend && rl.backend !== "firestore") {
      console.warn(
        "durable rate limit unavailable; using in-memory hourly IP fallback:",
        rl.backend,
        rl.error || ""
      );
      const rlHour = checkRateLimit(`v1ip:h:${ip}`, V1_IP_HOURLY, 60 * 60_000);
      if (!rlHour.allowed) {
        return jsonWithRateLimit(res, 429, {
          detail: `IP rate limit exceeded (${V1_IP_HOURLY}/hour). Spread traffic or contact support.`,
          retry_after_seconds: Math.max(1, Math.ceil((rlHour.resetMs - Date.now()) / 1000)),
          request_id: requestId,
        }, rlHour);
      }
      rl = { ...rlHour, backend: "memory-fallback", limit: V1_IP_HOURLY };
    } else if (!rl.allowed) {
      return jsonWithRateLimit(res, 429, {
        detail: `IP rate limit exceeded (${V1_IP_HOURLY}/hour). Spread traffic or contact support.`,
        retry_after_seconds: Math.max(1, Math.ceil((rl.resetMs - Date.now()) / 1000)),
        request_id: requestId,
      }, rl);
    }
    // Prefer showing the tighter remaining of the two windows
    rl.remaining = Math.min(rl.remaining, rlMem.remaining);
    rl.limit = V1_RPM;

    const context = body.context || "";
    const query = String(body.query || "").trim() ? String(body.query) : "";
    const mode = body.mode || "neural";
    const budgetRatio = mode === "fixed" ? (body.budget_ratio ?? 0.35) : 0.35;
    const ccr = body.ccr === true || body.ccr === "true";
    // No query, or one that names no target ("Summarize this context."): query-anchored
    // extraction has nothing to anchor on and can keep only a header. Use the budgeted digest.
    // (CCR keeps its own query path; it is not labelled dump mode.)
    const dumpMode = isGenericQuery(body.query) && !ccr;
    const cache_prefix = body.cache_prefix === true || body.cache_prefix === "true";
    const coding_agent = body.coding_agent || null;
    const skipLog = body.log === false || body.log === "false";
    const source = body.source || null;
    const session_id = body.session_id || null;

    if (!context.trim()) {
      return json(res, 422, { detail: "context required", request_id: requestId }, {
        "Idempotency-Key": requestId,
      });
    }
    if (context.length > 120_000) {
      return json(res, 422, { detail: "context too long (120k max)", request_id: requestId }, {
        "Idempotency-Key": requestId,
      });
    }

    const authenticated = await withTimeout(authenticateKey(raw), 8000, "authenticate");

    // Single-flight lease BEFORE compress so concurrent identical Idempotency-Keys
    // cannot run the engine N times. Completed rows replay; in-flight returns 409.
    if (clientIdem) {
      const lease = await withTimeout(
        reserveIdempotencyLease(authenticated.ownerUid, clientIdem, fingerprint),
        10000,
        "idempotency_lease"
      );
      if (lease.status === "completed") {
        const prev = lease.data || {};
        if (prev.response?.compressed_text) {
          const replay = enforceCompressionSafety(context, prev.response);
          if (replay.compression_safety.status === "passthrough") {
            replay.ccr = null;
            replay.cache_prefix_applied = false;
          }
          try {
            const { loadLedger } = require("../_lib/billing-ledger");
            const usage = await withTimeout(loadLedger(authenticated.ownerUid, authenticated.owner.customClaims || {}), 2500, "replay_quota");
            attachCompressionQuota(replay, authenticated.owner, usage);
          } catch (_) {
            replay.warnings = [...new Set([...(replay.warnings || []), "Current quota status is unavailable; check usage_summary before further compression."])];
          }
          res.setHeader("Idempotency-Key", requestId);
          return jsonWithRateLimit(
            res,
            200,
            {
              ...replay,
              request_id: requestId,
              idempotent_replay: true,
            },
            rl
          );
        }
        // Billed but replay body expired — fall through to recompute without re-billing
        // (applyUsageAndBurn will see completed row and already:true).
      } else if (lease.status === "pending") {
        const err = new Error(
          "A request with this Idempotency-Key is already in progress. Retry shortly."
        );
        err.status = 409;
        err.code = "idempotency_in_progress";
        throw err;
      } else {
        leaseHeld = true;
        leaseOwnerUid = authenticated.ownerUid;
      }
    }

    await withTimeout(enforceUsageLimit(authenticated.owner), 10000, "usage_limit");

    if (mode === "fixed" && (budgetRatio < 0.05 || budgetRatio > 1)) {
      const err = new Error("invalid budget_ratio");
      err.status = 422;
      throw err;
    }

    const compressStarted = Date.now();
    if (mode === "fixed") {
      const err = new Error("fixed budget mode is deprecated; use neural or default compression");
      err.status = 410;
      err.code = "mode_deprecated";
      throw err;
    }

    let result = enforceCompressionSafety(
      context,
      await (ccr
        ? compressCCR(context, query)
        : dumpMode
          // No task to anchor on. Fast keeps every line that matters (errors, failures,
          // summaries) and only drops passing-test/log/progress noise, or passes through.
          // The legacy dump compiler cuts to a fixed ratio and can drop the failing line.
          ? (fastEngineEnabled()
            ? compressAdaptive(context, "")
            : { ...compress(context, query, DUMP_KEEP_RATIO), mode: "dump" })
          : compressAdaptive(context, query))
    );
    const latencyMs = Math.max(0, Date.now() - compressStarted);

    const remainingMs = () => HARD_BUDGET_MS - (Date.now() - requestStarted);

    // Infer source when client omitted it (agent key name / coding_agent).
    const inferredSource =
      source ||
      (coding_agent ? "agent" : null) ||
      (authenticated.user?.name && /coding agent|cli|mcp|plugin/i.test(authenticated.user.name)
        ? "agent"
        : "api");

    // CacheAligner: persist block-level hashes to Blob (async, after mutateStore completes)
    // The compressCCR result (compiler+CCR mode) already has [SC-Retrieve: hash] markers
    // interspersed at the exact positions where blocks were dropped. We just need to
    // persist each block's text to Blob so retrieval works across cold starts.
    // For fixed+CCR, fall back to basic full-context storage (no block markers).
    let ccrInfo = null;
    let compressedText = result.compressed_text;
    if (ccr && result.compression_safety.status !== "passthrough") {
      let storedOk = false;
      if (remainingMs() > 2500) {
        try {
          if (result.ccr) {
            const { stored, stored_hashes, full_stored } = await withTimeout(
              storeCcrBlocks(result.ccr, context, {
                ownerUid: authenticated.ownerUid,
                keyId: authenticated.keyId || authenticated.user?.id,
              }),
              Math.min(8000, remainingMs() - 1000),
              "ccr_store"
            );
            if (stored) {
              storedOk = true;
              // `hash` is null when the whole-context key collided with a
              // different original, so the engine refused to claim it. Only
              // advertise a retrieve_url for a key we actually own.
              ccrInfo = {
                hash: result.ccr.hash || null,
                marker_hashes: result.ccr.marker_hashes || [],
                markers_count: result.ccr.markers_count || 0,
                stored_hashes,
                full_stored,
                ...(result.ccr.hash
                  ? { retrieve_url: `/retrieve?hash=${result.ccr.hash}` }
                  : {}),
              };
            }
          } else {
            const { simpleHash, ccrStoreFirestore } = require("../_lib/engine");
            const ccrHash = simpleHash(context);
            const stored = await withTimeout(
              ccrStoreFirestore(ccrHash, context, {
                ownerUid: authenticated.ownerUid,
                keyId: authenticated.keyId || authenticated.user?.id,
              }),
              Math.min(5000, remainingMs() - 1000),
              "ccr_store_full"
            );
            if (stored) {
              storedOk = true;
              ccrInfo = {
                hash: ccrHash,
                marker_hashes: [],
                markers_count: 0,
                stored_hashes: [],
                full_stored: true,
                retrieve_url: `/retrieve?hash=${ccrHash}`,
              };
            }
          }
        } catch (err) {
          console.warn("CCR store failed:", err.message);
        }
      }
      // Persistence is part of a valid CCR result — never return dangling retrieve markers.
      if (!storedOk) {
        compressedText = stripRetrieveMarkers(compressedText);
        ccrInfo = null;
      }
    }

    // CacheAligner: optionally wrap compressed text for provider prompt/prefix
    // caching. SuperCompress does not operate inside model KV cache.
    const rawText = ccrInfo && ccrInfo.markers_count === 0 && ccrInfo.hash
      ? compressedText + `\n[SC-Retrieve: ${ccrInfo.hash}]\n`
      : compressedText;
    const cachePrefixApplied = cache_prefix && result.compression_safety.status !== "passthrough";
    const candidateText = cachePrefixApplied
      ? wrapCompressedForCache(rawText, query).wrapped
      : rawText;
    result = enforceCompressionSafety(context, { ...result, compressed_text: candidateText });
    const finalText = result.compressed_text;
    const passedThrough = result.compression_safety.status === "passthrough";
    if (passedThrough) ccrInfo = null;

    const keptTokens =
      result.kept_tokens ?? result.compressed_tokens ?? result.tokens_out ?? 0;
    const originalTokens = result.original_tokens ?? 0;

    // Never hand back something no smaller than the input, and never bill for it.
    const safety = assessResult({
      originalTokens,
      keptTokens,
      originalChars: context.length,
      deliveredChars: finalText.length,
      dumpMode,
    });
    if (safety.passthrough) {
      if (leaseHeld && leaseOwnerUid && requestId) {
        try {
          await releaseIdempotencyLease(leaseOwnerUid, requestId);
        } catch (_) {}
        leaseHeld = false;
      }
      res.setHeader("Idempotency-Key", requestId);
      return jsonWithRateLimit(res, 200, {
        compressed_text: context,
        original_tokens: originalTokens,
        kept_tokens: originalTokens,
        tokens_saved: 0,
        tokens_saved_pct: 0,
        kv_savings_pct: 0,
        warnings: result.warnings || [],
        compression_safety: result.compression_safety,
        fallback_reason: result.fallback_reason || safety.reason,
        cache_prefix_applied: false,
        ccr: null,
        passthrough: true,
        passthrough_reason: safety.reason,
        notice:
          `Returned the input unchanged: compression would have saved ${safety.saved_pct}% ` +
          `(${keptTokens} vs ${originalTokens} tokens). Not billed.`,
        billed: false,
        mode: result.mode || (dumpMode ? "dump" : "compiler"),
        query_mode: dumpMode ? "dump" : "query",
        latency_ms: latencyMs,
        coding_agent: coding_agent || null,
        source: inferredSource,
        request_id: requestId,
      }, rl);
    }
    const responseBody = {
      compressed_text: finalText,
      original_tokens: originalTokens,
      kept_tokens: keptTokens,
      tokens_saved:
        result.tokens_saved ?? Math.max(0, originalTokens - keptTokens),
      tokens_saved_pct: Math.round((result.tokens_saved_pct ?? result.kv_savings_pct ?? 0) * 100) / 100,
      // deprecated alias — same value as tokens_saved_pct
      kv_savings_pct: Math.round((result.tokens_saved_pct ?? result.kv_savings_pct ?? 0) * 100) / 100,
      kept_line_ratio: result.kept_line_ratio,
      policy_name: result.policy_name,
      mode: result.mode || "compiler",
      keep_ratio: result.keep_ratio ?? result.budget_ratio,
      answer_quality: result.answer_quality,
      important_kept_pct: result.important_kept_pct,
      critical_lines_total: result.critical_lines_total,
      critical_lines_kept: result.critical_lines_kept,
      critical_lines_dropped: result.critical_lines_dropped,
      compression_risk: result.compression_risk,
      verifier: result.verifier,
      kept_blocks: result.kept_blocks,
      dropped_blocks: result.dropped_blocks,
      cache_prefix_applied: cachePrefixApplied && !passedThrough,
      ccr: ccrInfo,
      latency_ms: latencyMs,
      coding_agent: coding_agent || null,
      source: inferredSource,
      request_id: requestId,
      checkpoint: result.checkpoint || null,
      params_m: result.params_m ?? null,
      threshold: result.threshold ?? null,
      neural_keep_fallback: result.neural_keep_fallback === true,
      fallback_reason: result.fallback_reason || null,
      warnings: result.warnings || [],
      compression_safety: result.compression_safety,
      query_mode: dumpMode ? "dump" : "query",
      ...(dumpMode
        ? {
            notice:
              "Dump mode (no specific query): kept about half of the input by structure and salience. " +
              "Pass the user's question as `query` for a targeted, much smaller digest.",
          }
        : {}),
      ...(safety.warning ? { compression_warning: safety.warning } : {}),
    };

    // Billing is fail-closed: never return compressed text without a durable charge/quota write.
    // Persist responseBody so identical Idempotency-Key retries replay instead of recomputing.
    try {
      const recordedUsage = await withTimeout(
        recordUsage(authenticated.user, authenticated.owner, result, {
          requestId,
          fingerprint,
          response: responseBody,
        }),
        Math.max(2500, Math.min(20000, remainingMs() - 1500)),
        "record_usage"
      );
      attachCompressionQuota(responseBody, authenticated.owner, recordedUsage);
    } catch (err) {
      if (err.paywall || err.status === 402) throw err;
      const e = new Error(
        err.code === "timeout"
          ? "Billing timed out — compression not delivered. Retry with the same Idempotency-Key."
          : "Billing unavailable — compression not delivered. Retry with the same Idempotency-Key."
      );
      e.status = err.status || 503;
      e.code = err.code || "billing_unavailable";
      e.requestId = requestId;
      throw e;
    }

    // Analytics / agent meters ONLY after immutable successful billing — never credit
    // usage for a request that was rejected by recordUsage.
    // Preview logging is OPT-IN (SC_COMPRESS_LOG_PREVIEWS=1). Default: no context bodies stored.
    const logPreviews =
      process.env.SC_COMPRESS_LOG_PREVIEWS === "1" ||
      process.env.SC_COMPRESS_LOG_PREVIEWS === "true";
    if (!skipLog && logPreviews && remainingMs() > 2500) {
      try {
        const { appendCompressLog } = require("../_lib/compress-log");
        const tokensSaved = Math.max(
          0,
          result.tokens_saved ?? Math.max(0, (result.original_tokens || 0) - (keptTokens || 0))
        );
        await withTimeout(appendCompressLog(authenticated.ownerUid, {
          query,
          original_preview: context,
          compressed_preview: finalText,
          tokens_in: result.original_tokens,
          tokens_out: keptTokens,
          tokens_saved: tokensSaved,
          tokens_saved_pct: result.tokens_saved_pct ?? result.kv_savings_pct,
          coding_agent: coding_agent || null,
          key_prefix: authenticated.user?.prefix || raw.slice(0, 16),
          mode,
          source: inferredSource,
          session_id: session_id || null,
          latency_ms: latencyMs,
        }), Math.min(3000, remainingMs() - 800), "compress_log");
      } catch (err) {
        console.warn("compress log skipped:", err.message);
      }
    }

    if (coding_agent && remainingMs() > 2000) {
      try {
        const { trackCodingAgentUsage } = require("../_lib/store");
        const tokensSaved = Math.max(0, (result.original_tokens || 0) - (keptTokens || 0));
        await withTimeout(trackCodingAgentUsage(authenticated.ownerUid, coding_agent, {
          original_tokens: result.original_tokens,
          kept_tokens: keptTokens,
          tokens_saved: tokensSaved,
          latency_ms: latencyMs,
          // Never persist query text — privacy: analytics is counts/latency/source only.
          source: inferredSource,
        }), Math.min(2500, remainingMs() - 500), "coding_agent_usage");
      } catch (err) {
        console.warn("Failed to track coding agent usage:", err.message);
      }
    }

    // Optional control-plane hooks (flags default OFF). Additive fields only.
    try {
      const { maybeAttachControlPlane } = require("../_lib/cp-hooks");
      maybeAttachControlPlane(responseBody, {
        key_id: authenticated?.user?.prefix || authenticated?.user?.id,
        org_id: authenticated?.ownerUid,
        agent_id: coding_agent || null,
        idempotency_key: requestId,
        latency_ms: latencyMs,
        strategy: responseBody.mode === "compiler" ? "compiler" : undefined,
      });
    } catch (err) {
      console.warn("cp-hooks skipped:", err.message || err);
    }

    res.setHeader("Idempotency-Key", requestId);
    return jsonWithRateLimit(res, 200, responseBody, rl);
  } catch (err) {
    if (leaseHeld && leaseOwnerUid && requestId) {
      try {
        await releaseIdempotencyLease(leaseOwnerUid, requestId);
      } catch (_) {}
    }
    let status = err.status || 500;
    if (err.code === "timeout" && !err.status) status = 504;
    // Expected auth/validation failures are not production incidents — avoid
    // inflating Vercel Observability error rate via console.error.
    if (status >= 500) console.error("compress error", err);
    else console.warn("compress client error", status, err.message || err);
    const idHeaders = requestId ? { "Idempotency-Key": requestId } : undefined;
    if (err.paywall && err.payload) {
      return json(res, status, {
        ...err.payload,
        detail: err.payload.detail || err.message || String(err),
        ...(requestId ? { request_id: requestId } : {}),
      }, idHeaders);
    }
    return json(res, status, {
      detail: err.message || String(err),
      ...(err.code ? { code: err.code } : {}),
      ...(err.paywall ? { paywall: true } : {}),
      ...(requestId ? { request_id: requestId } : {}),
    }, idHeaders);
  }
};

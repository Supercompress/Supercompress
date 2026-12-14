/**
 * Shared HTTP helpers for Vercel serverless routes.
 * Includes rate limiting, body size enforcement, and security headers.
 *
 * Rate limiter: in-process Map (fast) + optional Firestore durable limiter
 * (see rate-limit-durable.js) for multi-instance enforcement.
 * Pair with Vercel Spend Management + Firewall for hard budget caps.
 */

const RATE_LIMIT_WINDOW_MS = 60_000;  // 1-minute window
const MAX_BODY_BYTES = 200_000;       // 200KB max request body

/* ── In-memory rate limiter (sliding window per key) ── */
const rateCounters = new Map();

/**
 * @param {string} key - e.g. "ip:1.2.3.4" or "key:sc_live_xxx"
 * @param {number} maxRequests - max requests per window
 * @param {number} [windowMs] - window in ms, default 60s
 * @returns {{ allowed: boolean, remaining: number, resetMs: number }}
 */
function checkRateLimit(key, maxRequests, windowMs = RATE_LIMIT_WINDOW_MS) {
  const now = Date.now();

  // Periodic cleanup: prevent unbounded Map growth within warm lambda
  if (rateCounters.size > 5000) {
    const cutoff = now - windowMs * 2;
    for (const [k, v] of rateCounters) {
      if (v.windowStart < cutoff) rateCounters.delete(k);
    }
  }

  let entry = rateCounters.get(key);

  if (!entry || (now - entry.windowStart) > windowMs) {
    entry = { windowStart: now, count: 0 };
    rateCounters.set(key, entry);
  }

  entry.count += 1;
  const remaining = Math.max(0, maxRequests - entry.count);
  const resetMs = entry.windowStart + windowMs;

  return {
    allowed: entry.count <= maxRequests,
    remaining,
    resetMs,
    limit: maxRequests,
  };
}

/* ── Helpers ── */

/**
 * Client IP for rate limits.
 * - Gateway app on Fly (SC_API_SURFACE=gateway): clients connect to Fly directly, and Fly
 *   appends to whatever X-Forwarded-For the client sent, so only Fly-Client-IP is trusted.
 * - supercompress-api: website traffic arrives through Vercel rewrites, so Fly-Client-IP is
 *   a shared Vercel egress address. Vercel overwrites X-Forwarded-For with the real client,
 *   so its first entry is used (the pre-existing behaviour).
 * Off Fly, Fly-Client-IP is ignored: a client could send it.
 */
function clientIp(req) {
  const onFlyGateway =
    process.env.FLY_APP_NAME && String(process.env.SC_API_SURFACE || "").trim() === "gateway";
  const fly = onFlyGateway && req.headers["fly-client-ip"];
  if (fly) return String(fly).trim();
  return req.headers["x-forwarded-for"]?.split(",")[0]?.trim()
    || req.headers["x-real-ip"]
    || req.socket?.remoteAddress
    || "unknown";
}

function parseFormEncoded(str) {
  const result = {};
  if (!str) return result;
  const pairs = str.split("&");
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const key = decodeURIComponent(pair.slice(0, idx).replace(/\+/g, " "));
    const val = decodeURIComponent(pair.slice(idx + 1).replace(/\+/g, " "));
    result[key] = val;
  }
  return result;
}

/**
 * Safely read request body, handling pre-parsed (Vercel default), JSON string,
 * and form-encoded (application/x-www-form-urlencoded) cases.
 * Returns parsed object, or throws 413 if body exceeds MAX_BODY_BYTES.
 */
function estimateBodyBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return MAX_BODY_BYTES + 1;
  }
}

function readBody(req, opts = {}) {
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_BODY_BYTES;
  // Vercel serverless parses JSON bodies before the handler — req.body is already an object
  if (typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)) {
    const bytes = estimateBodyBytes(req.body);
    if (bytes > maxBytes) {
      const err = new Error(`Request body too large (max ${maxBytes / 1000}KB)`);
      err.status = 413;
      throw err;
    }
    return req.body;
  }
  // Raw string body (bodyParser disabled or non-JSON content type)
  if (typeof req.body === "string") {
    const bytes = Buffer.byteLength(req.body, "utf8");
    if (bytes > maxBytes) {
      const err = new Error(`Request body too large (max ${maxBytes / 1000}KB)`);
      err.status = 413;
      throw err;
    }
    // Support form-encoded POST (simpler curl: -d "context=...&query=...")
    // Determine parsing strategy based on Content-Type, with a fallback heuristic
    const ct = (req.headers["content-type"] || "").toLowerCase();
    const isForm = ct.includes("application/x-www-form-urlencoded");
    const isJson = ct.includes("application/json");
    const trimmed = req.body.trim();
    if (isForm || (!isJson && trimmed !== "" && !trimmed.startsWith("{"))) {
      return parseFormEncoded(trimmed);
    }
    return req.body ? JSON.parse(req.body) : {};
  }
  // null, undefined, or other
  return {};
}

/* ── Response helpers ── */

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-API-Key, Idempotency-Key, X-Request-Id, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID"
  );
}

/** Attach security headers to every response. */
function securityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Strict-Transport-Security",
    "max-age=63072000; includeSubDomains; preload"
  );
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), interest-cohort=()"
  );
}

/** Attach rate-limit headers to a response. */
function rateLimitHeaders(res, { remaining, resetMs, limit }) {
  res.setHeader("X-RateLimit-Limit", String(limit));
  res.setHeader("X-RateLimit-Remaining", String(remaining));
  res.setHeader("X-RateLimit-Reset", String(Math.ceil(resetMs / 1000)));
}

function json(res, status, body, extraHeaders) {
  cors(res);
  securityHeaders(res);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.status(status).json(body);
}

/**
 * True when the request carries an API key / Bearer token (real client).
 * Missing credentials = scanner/probe noise for Observability error-rate.
 */
function hasAuthCredentials(req) {
  const h = req.headers || {};
  if (h["x-api-key"] && String(h["x-api-key"]).trim()) return true;
  if (h.authorization && String(h.authorization).trim()) return true;
  return false;
}

/**
 * Soft-200 for bot/scanner probes so Vercel Observability error rate stays ~0.
 * Real clients still get proper 4xx when they send credentials / valid payloads.
 * Body always includes ok:false so dashboards/SDKs can detect soft responses.
 */
function softProbe(res, detail, extra = {}) {
  return json(res, 200, { ok: false, probe: true, detail, ...extra });
}

/** Convenience: JSON response with rate-limit headers. */
function jsonWithRateLimit(res, status, body, rl) {
  rateLimitHeaders(res, {
    remaining: rl.remaining,
    resetMs: rl.resetMs,
    limit: rl.limit,
  });
  json(res, status, body);
}

function methodNotAllowed(res) {
  // Prefer softProbe at call sites for scanner-heavy routes; keep helper for rare cases.
  json(res, 405, { detail: "Method not allowed" });
}

module.exports = {
  cors,
  json,
  jsonWithRateLimit,
  methodNotAllowed,
  softProbe,
  hasAuthCredentials,
  securityHeaders,
  rateLimitHeaders,
  checkRateLimit,
  clientIp,
  readBody,
  MAX_BODY_BYTES,
};

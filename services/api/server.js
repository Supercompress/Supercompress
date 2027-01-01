/**
 * Fly-hosted SuperCompress API — Vercel-compatible adapter for api/*.js handlers.
 * Website / marketing stays on Vercel.
 */

"use strict";

const { skipFirestore } = require("../../api/_lib/firebase-off");
const http = require("http");
const { URL } = require("url");
const { resolveRoute } = require("./routes");

const PORT = Number(process.env.PORT || 8080);
const MAX_BODY = Number(process.env.SC_API_MAX_BODY_BYTES || 200_000);

/** Bytes of request bodies held in memory at once, across all requests (the VM has 1-2 GB). */
const MAX_BUFFERED_BYTES = Number(process.env.SC_API_MAX_BUFFERED_BYTES || 256 * 1024 * 1024);
let bufferedBytes = 0;

function wrapRes(res) {
  if (res.__scWrapped) return res;
  res.__scWrapped = true;

  const origEnd = res.end.bind(res);
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    if (!res.getHeader("content-type")) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    const payload = JSON.stringify(body);
    return origEnd(payload);
  };
  res.send = (body) => {
    if (body != null && typeof body === "object" && !Buffer.isBuffer(body)) {
      return res.json(body);
    }
    return origEnd(body);
  };
  res.redirect = (statusOrUrl, maybeUrl) => {
    let status = 302;
    let location = statusOrUrl;
    if (typeof statusOrUrl === "number") {
      status = statusOrUrl;
      location = maybeUrl;
    }
    res.statusCode = status;
    res.setHeader("Location", location);
    return origEnd();
  };
  return res;
}

/** Values a large-body request may hold. Real ones are a few thousand long strings. */
const MAX_JSON_VALUES = 250_000;

/**
 * "[],[],[]…" takes 13 times its size in memory once parsed, so 16 MB of it is over 200 MB.
 * Counts commas and opening brackets outside strings, before parsing.
 */
function assertJsonShape(buf) {
  if (buf.length <= MAX_JSON_VALUES) return;
  let values = 0;
  let inString = false;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (c === 34) inString = !inString;
    else if (inString) i += c === 92 ? 1 : 0;
    else if ((c === 44 || c === 91 || c === 123) && ++values > MAX_JSON_VALUES) {
      const err = new Error("The JSON body has too many values");
      err.status = 413;
      throw err;
    }
  }
}

function readBufferedBody(req, res, limit) {
  return new Promise((resolve, reject) => {
    if (req.destroyed || res.destroyed) return reject(new Error("client_closed_request"));
    const chunks = [];
    let total = 0;
    let counted = 0;
    let refused = false;
    // Counted until the request is over, not just read: the parsed body lives that long.
    res.once("close", () => {
      bufferedBytes -= counted;
      counted = 0;
    });
    req.on("data", (chunk) => {
      // Already answered 413/503: drop the rest unread, and uncounted (close has passed).
      if (refused) return;
      total += chunk.length;
      if (total <= limit) {
        counted += chunk.length;
        bufferedBytes += chunk.length;
        if (bufferedBytes > MAX_BUFFERED_BYTES) {
          const err = new Error("Server is busy. Retry shortly.");
          err.status = 503;
          refused = true;
          reject(err);
          chunks.length = 0;
          return;
        }
      }
      if (total > limit) {
        const err = new Error(`Request body too large (max ${limit} bytes)`);
        err.status = 413;
        refused = true;
        reject(err);
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseBody(buf, contentType) {
  if (!buf || buf.length === 0) return {};
  const ct = String(contentType || "").toLowerCase();
  const text = buf.toString("utf8");
  if (ct.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  if (ct.includes("application/json") || text.trim().startsWith("{") || text.trim().startsWith("[")) {
    try {
      return JSON.parse(text);
    } catch {
      const err = new Error("Invalid JSON body");
      err.status = 400;
      throw err;
    }
  }
  return text;
}

async function dispatch(req, res, routeResolver = resolveRoute) {
  wrapRes(res);
  res.setHeader("X-SC-Host", "fly");

  try {
    const url = new URL(req.url || "/", "http://localhost");
    const route = routeResolver(url.pathname, url.searchParams);

    if (!route) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ detail: "Not found", host: "fly" }));
      return;
    }

    req.query = { ...(route.query || {}) };
    for (const [k, v] of url.searchParams.entries()) {
      if (req.query[k] == null) req.query[k] = v;
    }

    if (route.rawBody) {
      // Stripe webhook reads the stream itself
      await route.handler(req, res);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      req.body = {};
    } else if (route.lazyBody && req.body == null) {
      // Large-body routes: the handler asks for the body once it knows who is calling, so a
      // stranger cannot fill the memory every stream on this machine depends on.
      req.readJson = async () => {
        const buf = await readBufferedBody(req, res, route.maxBodyBytes || MAX_BODY);
        assertJsonShape(buf);
        return parseBody(buf, req.headers["content-type"]);
      };
      if (!/^(Bearer\s+)?sc_/i.test(String(req.headers.authorization || ""))) res.setHeader("Connection", "close");
    } else if (req.body == null) {
      const buf = await readBufferedBody(req, res, route.maxBodyBytes || MAX_BODY);
      req.body = parseBody(buf, req.headers["content-type"]);
    }

    await route.handler(req, res);
  } catch (err) {
    const proposedStatus = err.status || err.statusCode || (err instanceof URIError ? 400 : 500);
    const status = Number.isInteger(proposedStatus) && proposedStatus >= 400 && proposedStatus <= 599
      ? proposedStatus : 500;
    if (!res.headersSent) {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          detail: status >= 500 ? "Internal server error" : err.message,
          host: "fly",
        })
      );
    } else if (!res.writableEnded) res.destroy();
    if (status >= 500) {
      console.error("sc-api error:", err);
    }
  }
}

function createServer(routeResolver = resolveRoute) {
  const inFlight = new Set();
  const server = http.createServer((req, res) => {
    // Fast liveness path — never waits on compress/auth/neural work.
    const pathOnly = String(req.url || "/").split("?")[0];
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (pathOnly === "/health" || pathOnly === "/api/health")
    ) {
      wrapRes(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("X-SC-Host", "fly");
      res.end(
        JSON.stringify({
          ok: true,
          service: process.env.FLY_APP_NAME ? "supercompress-fly" : "supercompress-vercel",
          // This release subtracts gateway charges from the balance, on the claims ledger only.
          // deploy-gateway.sh checks it.
          gateway_spend: skipFirestore(),
        })
      );
      return;
    }
    const work = dispatch(req, res, routeResolver).finally(() => inFlight.delete(work));
    inFlight.add(work);
  });
  /** Resolves once every handler has returned; some still bill after the response has ended. */
  server.settled = async () => {
    while (inFlight.size) await Promise.allSettled(inFlight);
  };
  return server;
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`sc-api listening on :${PORT}`);
  });
  function shutdown(sig) {
    console.log(`sc-api shutting down (${sig})`);
    server.close(async () => {
      if (process.env.SC_API_SURFACE === "gateway") {
        // A stream is charged after its response ends, and charges waiting on a retry live in
        // this process: finish both before it goes.
        await server.settled();
        await require("../../api/_lib/cp-billing").processCreditBilling().drain().catch(() => {});
        await require("../gateway/http").getProcessActivity().flush();
      } else {
        await require("../../api/_lib/ambassador-audience").flush().catch(() => {});
      }
      process.exit(0);
    });
    // Stay under the Fly kill_timeout so in-flight streams finish and settle billing:
    // 180s on supercompress-api, 300s on the gateway (fly.gateway.toml sets the grace).
    const grace = Number(process.env.SC_SHUTDOWN_GRACE_MS) > 0 ? Number(process.env.SC_SHUTDOWN_GRACE_MS) : 170_000;
    setTimeout(() => process.exit(1), grace).unref();
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

module.exports = { createServer };

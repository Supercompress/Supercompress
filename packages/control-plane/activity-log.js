"use strict";

/**
 * What each account sees of its own gateway traffic: its recent calls and daily totals.
 *
 * The ledger is for the request in flight and is shared by every account, so one busy account
 * can push another's rows out of it. This log is bounded per account instead: the last
 * `recent` calls, and per-day, per-model totals for `days` days.
 *
 * Metadata only (ids, model names, token counts, dollars, timings, codes), never prompts,
 * answers or key material. With `dir` set, rows are also appended to one JSONL file per UTC
 * day and read back on start, so history survives a deploy; without it, history starts when
 * the process does, and `since` says when that was.
 */

const fs = require("node:fs");
const path = require("node:path");

const COUNTS = [
  "requests", "errors", "input_tokens", "cached_input_tokens", "output_tokens",
  "original_tokens", "tokens_saved", "list_usd", "charged_usd", "saved_compression_usd", "saved_routing_usd",
];
const FILE = /^activity-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const opt = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const dayOf = (at) => String(at).slice(0, 10);

/** Ledger record + its obs → the flat row an account sees. */
function activityRow(rec = {}, at = new Date().toISOString()) {
  const o = rec.meta?.obs || {};
  const p = o.provider || {};
  const c = o.compression || {};
  const cost = o.cost || {};
  return {
    id: rec.id,
    at,
    key_id: rec.key_id || null,
    agent_id: rec.agent_id ? String(rec.agent_id).slice(0, 80) : null,
    status: o.error ? (o.error.class === "cancelled" ? "cancelled" : "error") : "ok",
    error_code: o.error?.code || null,
    http_status: o.error?.http_status ?? 200,
    stream: Boolean(o.stream),
    requested_model: o.routing?.requested_model ? String(o.routing.requested_model).slice(0, 120) : null,
    model: o.routing?.model || null,
    provider: o.routing?.provider || null,
    mode: o.routing?.mode || null,
    route_reason: o.routing?.reason || null,
    category: o.routing?.classifier?.category || null,
    difficulty: o.routing?.classifier?.difficulty || null,
    tier: opt(o.routing?.classifier?.tier),
    input_tokens: opt(p.input_tokens),
    cached_input_tokens: opt(p.cached_input_tokens),
    output_tokens: opt(p.output_tokens),
    original_tokens: opt(c.original_tokens),
    tokens_saved: n(c.tokens_saved),
    ttft_ms: opt(p.ttft_ms),
    latency_ms: opt(o.latency_ms),
    fallbacks: (p.fallbacks || []).slice(0, 5).map((f) => ({ model: f.model || null, code: f.code || null })),
    list_usd: opt(cost.list_usd),
    charged_usd: n(cost.charged_usd),
    // A failed call saved nothing.
    saved_compression_usd: o.error ? 0 : n(cost.saved_compression_usd),
    saved_routing_usd: o.error ? 0 : n(cost.saved_routing_usd),
  };
}

function zero() {
  return Object.fromEntries(COUNTS.map((k) => [k, 0]));
}

function addTotals(into, from) {
  for (const k of COUNTS) into[k] += from[k];
  return into;
}

function rounded(t) {
  const out = {};
  for (const k of COUNTS) out[k] = k.endsWith("_usd") ? r6(t[k]) : t[k];
  return out;
}

/** @param {{ dir?: string, days?: number, recent?: number, maxAccounts?: number, now?: () => number }} [opts] */
function createActivityLog(opts = {}) {
  const now = opts.now || Date.now;
  const days = Math.max(1, Number(opts.days) || 30);
  const recentMax = Math.max(1, Number(opts.recent) || 200);
  const maxAccounts = Math.max(1, Number(opts.maxAccounts) || 5000);
  /** org → { recent: row[] (oldest first), days: Map<day, Map<model, totals>> }; least recently active first. */
  const accounts = new Map();
  let since = new Date(now()).toISOString();
  let dir = opts.dir ? path.resolve(String(opts.dir)) : null;
  let writes = Promise.resolve();
  let warned = false;
  let prunedFor = "";

  const oldestDay = () => dayOf(new Date(now() - (days - 1) * DAY_MS).toISOString());

  function count(models, row, sign) {
    const key = row.model || "";
    if (!models.has(key)) models.set(key, { provider: row.provider, ...zero() });
    const t = models.get(key);
    for (const k of COUNTS) {
      if (k === "requests") t.requests += sign;
      else if (k === "errors") t.errors += row.status === "error" ? sign : 0;
      else t[k] += sign * n(row[k]);
    }
  }

  function apply(org, row) {
    let a = accounts.get(org);
    if (a) accounts.delete(org);
    else a = { recent: [], days: new Map() };
    accounts.set(org, a);
    if (accounts.size > maxAccounts) accounts.delete(accounts.keys().next().value);

    const day = dayOf(row.at);
    if (!a.days.has(day)) {
      a.days.set(day, new Map());
      for (const d of a.days.keys()) if (d < oldestDay()) a.days.delete(d);
    }
    const models = a.days.get(day);
    if (!models) return;
    // A call can be finalized twice (a stage fails, then the final stage closes it): count it once.
    const seen = a.recent.findIndex((r) => r.id === row.id);
    if (seen >= 0) {
      const old = a.recent[seen];
      count(a.days.get(dayOf(old.at)) || new Map(), old, -1);
      count(models, row, 1);
      a.recent[seen] = row;
      return;
    }
    count(models, row, 1);
    a.recent.push(row);
    if (a.recent.length > recentMax) a.recent.shift();
  }

  /** A charge confirmed after its call was recorded. */
  function applyCharge(org, c) {
    const a = accounts.get(org);
    if (!a) return;
    const t = a.days.get(dayOf(c.at))?.get(c.model || "");
    if (t) t.charged_usd += n(c.usd);
    const row = a.recent.find((r) => r.id === c.id);
    if (row) row.charged_usd = r6(row.charged_usd + n(c.usd));
  }

  function failed(what, err) {
    // Activity is a convenience: a full or missing disk must never fail a model call.
    if (!warned) console.error(`[cp] activity log ${what} failed; keeping it in memory only`, err?.code || err?.message);
    warned = true;
    dir = null;
  }

  function undeleted(err) {
    // Not worth losing the history over: writing may still work.
    if (err.code !== "ENOENT") console.warn("[cp] activity log could not delete an expired file", err.code);
  }

  async function prune(oldest) {
    for (const f of await fs.promises.readdir(dir)) {
      if (FILE.test(f) && FILE.exec(f)[1] < oldest) await fs.promises.unlink(path.join(dir, f)).catch(undeleted);
    }
  }

  /** Queue a cleanup of the files past the window, once each new day. */
  function tidy() {
    const today = dayOf(new Date(now()).toISOString());
    if (!dir || today === prunedFor) return;
    prunedFor = today;
    const oldest = oldestDay();
    writes = writes.then(() => dir && prune(oldest)).catch(undeleted);
  }

  function append(entry) {
    if (!dir) return;
    tidy();
    const file = path.join(dir, `activity-${dayOf(entry.at)}.jsonl`);
    const line = `${JSON.stringify(entry)}\n`; // now: a later charge changes the row in place
    writes = writes.then(() => dir && fs.promises.appendFile(file, line)).catch((err) => failed("write", err));
  }

  function load() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      const files = fs.readdirSync(dir).filter((f) => FILE.test(f)).sort();
      for (const f of files) {
        const file = path.join(dir, f);
        if (FILE.exec(f)[1] < oldestDay()) {
          try {
            fs.unlinkSync(file);
          } catch (err) {
            undeleted(err);
          }
          continue;
        }
        const text = fs.readFileSync(file, "utf8");
        // End a line cut short by a crash, or the next row would be joined to it and lost too.
        if (text && !text.endsWith("\n")) fs.appendFileSync(file, "\n");
        for (const line of text.split("\n")) {
          if (!line) continue;
          let e;
          try {
            e = JSON.parse(line);
          } catch {
            continue; // a line cut short by a crash
          }
          if (e.at && e.at < since) since = e.at;
          if (e.charge) applyCharge(e.org, { ...e.charge, at: e.at });
          else if (e.row) apply(e.org, { ...e.row, at: e.at });
        }
      }
    } catch (err) {
      failed("read", err);
    }
  }
  if (dir) load();
  // Expired rows must go even when no calls arrive.
  if (dir) setInterval(tidy, HOUR_MS).unref();

  /** Record one finished call. `rec` is the finalized ledger record. */
  function record(rec) {
    if (!rec?.org_id || !rec.id) return null;
    const row = activityRow(rec, new Date(now()).toISOString());
    apply(rec.org_id, row);
    append({ org: rec.org_id, at: row.at, row });
    return row;
  }

  /** `row` is what record() returned: by now it may have left the account's recent calls. */
  function charge(org, row, usd) {
    if (!row || !(n(usd) > 0)) return;
    const c = { id: row.id, model: row.model, usd: n(usd) };
    applyCharge(org, { ...c, at: row.at });
    append({ org, at: row.at, charge: c });
  }

  /** One account's totals over the last `window` UTC days, newest calls first. */
  function query(org, { window = 7, limit = 50 } = {}) {
    const span = Math.min(days, Math.max(1, Math.floor(Number(window)) || 7));
    const max = Math.min(recentMax, Math.max(0, Math.floor(Number(limit))));
    const a = accounts.get(org);
    const totals = zero();
    const byModel = new Map();
    const byDay = [];
    for (let i = span - 1; i >= 0; i--) {
      const day = dayOf(new Date(now() - i * DAY_MS).toISOString());
      const sum = zero();
      for (const [model, t] of a?.days.get(day) || []) {
        addTotals(sum, t);
        if (!model) continue; // refused before a model was chosen
        if (!byModel.has(model)) byModel.set(model, { provider: t.provider, ...zero() });
        addTotals(byModel.get(model), t);
      }
      addTotals(totals, sum);
      byDay.push({ day, ...rounded(sum) });
    }
    return {
      since,
      durable: Boolean(dir),
      window_days: span,
      totals: rounded(totals),
      by_day: byDay,
      by_model: [...byModel]
        .map(([model, t]) => ({ model, provider: t.provider, ...rounded(t) }))
        .sort((x, y) => y.charged_usd - x.charged_usd || y.requests - x.requests),
      recent: max ? (a?.recent || []).slice(-max).reverse() : [],
    };
  }

  return { record, charge, query, flush: () => writes };
}

module.exports = { createActivityLog, activityRow };

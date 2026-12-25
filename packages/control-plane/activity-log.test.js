"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createActivityLog } = require("./activity-log");

const rec = (id, org, over = {}) => ({
  id, org_id: org, key_id: "k1",
  meta: { obs: {
    stream: true, latency_ms: 900,
    routing: { requested_model: "auto", model: over.model || "m1", provider: "openai", mode: "auto", reason: "tier:1", classifier: { tier: 1, category: "docs" } },
    compression: { original_tokens: 1000, tokens_saved: 400 },
    provider: { input_tokens: 600, cached_input_tokens: 500, output_tokens: 20, ttft_ms: 200, fallbacks: [] },
    cost: { list_usd: 0.01, charged_usd: over.charged ?? 0.011, saved_compression_usd: 0.004, saved_routing_usd: 0.02 },
    error: over.error || null,
  } },
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sc-activity-"));

test("an account sees its own calls and totals, and nobody else's", () => {
  const log = createActivityLog();
  log.record(rec("a1", "alice"));
  log.record(rec("a2", "alice", { model: "m2" }));
  log.record(rec("b1", "bob"));
  const v = log.query("alice");
  assert.deepEqual(v.recent.map((r) => r.id), ["a2", "a1"]);
  assert.equal(v.totals.requests, 2);
  assert.equal(v.totals.charged_usd, 0.022);
  assert.equal(v.totals.tokens_saved, 800);
  assert.equal(v.by_day.length, 7);
  assert.equal(v.by_model.length, 2);
  assert.equal(log.query("carol").totals.requests, 0);
  assert.equal(v.durable, false);
});

test("a busy account cannot push out another account's calls", () => {
  const log = createActivityLog({ recent: 5 });
  log.record(rec("b1", "bob"));
  for (let i = 0; i < 50; i++) log.record(rec(`a${i}`, "alice"));
  assert.equal(log.query("bob").recent.length, 1);
  assert.equal(log.query("alice").recent.length, 5);
  assert.equal(log.query("alice").totals.requests, 50, "totals outlive the row list");
});

test("a call finalized twice counts once; a failed call counts as an error and saves nothing", () => {
  const log = createActivityLog();
  const failed = rec("x", "o", { charged: 0, error: { code: "upstream_error", http_status: 502, class: "error" } });
  log.record(failed);
  log.record(failed);
  const t = log.query("o").totals;
  assert.equal(t.requests, 1);
  assert.equal(t.errors, 1);
  assert.equal(t.saved_compression_usd, 0);
});

test("a charge confirmed later is added to its call and its day", () => {
  const log = createActivityLog();
  log.record(rec("x", "o", { charged: 0 }));
  log.charge("o", "x", 0.05);
  log.charge("o", "missing", 1);
  assert.equal(log.query("o").recent[0].charged_usd, 0.05);
  assert.equal(log.query("o").totals.charged_usd, 0.05);
});

test("history survives a restart, skips a cut-off line and drops days past the window", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "activity-2020-01-01.jsonl"), "{}\n");
  const one = createActivityLog({ dir });
  one.record(rec("x", "o", { charged: 0 }));
  one.record(rec("y", "o"));
  one.charge("o", "x", 0.05);
  await one.flush();
  const file = fs.readdirSync(dir).find((f) => f !== "activity-2020-01-01.jsonl");
  assert.ok(!fs.existsSync(path.join(dir, "activity-2020-01-01.jsonl")));
  fs.appendFileSync(path.join(dir, file), '{"org":"o","row":{"id"');
  const two = createActivityLog({ dir });
  assert.deepEqual(two.query("o").totals, one.query("o").totals);
  assert.equal(two.query("o").recent.length, 2);
  assert.equal(two.query("o").durable, true);
});

test("days past the window leave the totals", () => {
  let t = Date.parse("2026-01-01T12:00:00Z");
  const log = createActivityLog({ now: () => t, days: 3 });
  log.record(rec("x", "o"));
  t += 2 * 86_400_000;
  assert.equal(log.query("o", { window: 1 }).totals.requests, 0);
  assert.equal(log.query("o", { window: 3 }).totals.requests, 1);
  t += 86_400_000;
  assert.equal(log.query("o", { window: 30 }).totals.requests, 0);
});

test("a directory that cannot be written leaves the log working in memory", (t) => {
  t.mock.method(console, "error", () => {});
  const file = path.join(tmp(), "not-a-dir");
  fs.writeFileSync(file, "");
  const log = createActivityLog({ dir: file });
  log.record(rec("x", "o"));
  assert.equal(log.query("o").durable, false);
  assert.equal(log.query("o").totals.requests, 1);
});

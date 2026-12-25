"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { summarizeRequests, evaluateAlerts } = require("./obs");

describe("obs", () => {
  it("summarizes spend, compress, top agents", () => {
    const s = summarizeRequests([
      {
        status: "finalized",
        actual_usd: 0.2,
        agent_id: "a1",
        latency_ms: 10,
        compression: {
          original_tokens: 100,
          retained_tokens: 40,
          dollars_avoided_est: 0.01,
        },
      },
      {
        status: "finalized",
        actual_usd: 0.5,
        agent_id: "a2",
        error_class: "error",
        latency_ms: 30,
        compression: {
          original_tokens: 100,
          retained_tokens: 40,
          dollars_avoided_est: 0.01,
        },
      },
    ]);
    assert.equal(s.requests, 2);
    assert.equal(s.spend_usd, 0.7);
    assert.equal(s.compression.ratio, 0.4);
    assert.equal(s.top_agents[0].agent_id, "a2");
    assert.equal(s.latency_ms.p50, 10);
  });

  it("budget alerts", () => {
    const alerts = evaluateAlerts(
      { spend_usd: 85, requests: 10, errors: 0, compression: { ratio: 0.4 } },
      { budget_usd: 100 }
    );
    assert.ok(alerts.some((a) => a.code === "budget_80"));
  });
});

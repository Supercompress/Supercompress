"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

test("a dated ship campaign with no authored entry is not sent", () => {
  process.env.WEEKLY_SHIP_JSON = JSON.stringify({
    byCampaign: {
      "2026-w34-ship": { subject: "Old issue", bullets: ["stale"] },
    },
  });
  delete require.cache[require.resolve("./mail")];
  const mail = require("./mail");
  const copy = mail.weeklyEmailCopy({ email: "a@example.com", campaignId: "2027-W02-ship" });
  assert.equal(copy.subject, null);
  assert.match(copy.error, /^missing_unique_ship:2027-W02-ship$/);
});

test("a dated ship campaign with its own entry is sent", () => {
  process.env.WEEKLY_SHIP_JSON = JSON.stringify({
    byCampaign: {
      "2027-W01-ship": { subject: "This week", intro: "Hi.", bullets: ["One thing"] },
    },
  });
  delete require.cache[require.resolve("./mail")];
  const mail = require("./mail");
  const copy = mail.weeklyEmailCopy({ email: "a@example.com", campaignId: "2027-W01-ship" });
  assert.equal(copy.subject, "This week");
  assert.equal(copy.error, undefined);
  assert.match(copy.text, /- One thing/);
});

test("the ship campaign runs on Wednesday and the tip on Sunday", (t) => {
  const { resolveCampaign } = require("./weekly");
  const days = { "2027-01-06T16:00:00Z": "ship", "2027-01-10T16:00:00Z": "tip", "2027-01-08T16:00:00Z": null };
  for (const [iso, kind] of Object.entries(days)) {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(iso).getTime() });
    assert.equal(resolveCampaign({}).kind, kind, iso);
    t.mock.timers.reset();
  }
});

test("an issue can set its own closing line", () => {
  process.env.WEEKLY_SHIP_JSON = JSON.stringify({
    byCampaign: { "2027-W01-ship": { subject: "Sale", bullets: ["Half off"], close: "See you inside." } },
  });
  delete require.cache[require.resolve("./mail")];
  const copy = require("./mail").weeklyEmailCopy({ email: "a@example.com", campaignId: "2027-W01-ship" });
  assert.match(copy.text, /See you inside\.\n\nArjun/);
  assert.doesNotMatch(copy.text, /If any of this breaks/);
});

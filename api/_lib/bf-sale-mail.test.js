"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { bfSaleCopy, variantFor, SUBJECTS } = require("./bf-sale-mail");

describe("Black Friday sale email", () => {
  it("launch copy has the offer, the trial, the cancel promise and the deadline", () => {
    const c = bfSaleCopy({ stage: "launch", variant: 0, firstName: "Sam", email: "s@example.com" });
    assert.match(c.text, /^Hey Sam,/);
    assert.match(c.text, /1,000,000,000 tokens/);
    assert.match(c.text, /60% off for 3 months\. \$4\/month instead of \$10/);
    assert.match(c.text, /7-day free trial/);
    assert.match(c.text, /cancel in Billing before then and you won't be charged/);
    assert.match(c.text, /December 5 at 11:59pm PT/);
    assert.match(c.link, /utm_campaign=bf1b/);
  });

  it("never mentions the free tier going away", () => {
    for (const stage of Object.keys(SUBJECTS)) {
      for (let v = 0; v < SUBJECTS[stage].length; v++) {
        const c = bfSaleCopy({ stage, variant: v, email: "s@example.com" });
        assert.doesNotMatch(`${c.subject}\n${c.text}`, /free tier|free plan|no longer free|removing|1M free/i);
      }
    }
  });

  it("A/B variant is stable per address", () => {
    assert.equal(variantFor("A@example.com"), variantFor("a@example.com"));
    assert.ok(variantFor("a@example.com") < SUBJECTS.launch.length);
  });

  it("midweek email restates the deal, the trial, cancel and the Saturday deadline", () => {
    const c = bfSaleCopy({ stage: "midweek", variant: 0, firstName: "Sam", email: "s@example.com" });
    assert.match(c.subject, /ends Saturday/);
    assert.match(c.text, /\$4\/month for your first 3 months/);
    assert.match(c.text, /7-day free trial/);
    assert.match(c.text, /Cancel anytime in Billing/);
    assert.match(c.text, /December 5 at 11:59pm PT/);
    assert.match(c.link, /utm_content=midweek_0/);
  });
});

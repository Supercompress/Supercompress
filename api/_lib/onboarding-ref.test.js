/** Creator attribution. Run: node --test api/_lib/onboarding-ref.test.js */
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const ledger = require("./billing-ledger");

let live = {};
let writes = 0;
ledger.patchUserClaims = async (_uid, mutator) => {
  writes += 1;
  live = mutator({ ...live });
  return live;
};
const { saveRef, normalizeRef, normalizeHeard } = require("./onboarding");

const owner = (ageDays, customClaims = {}) => ({
  customClaims,
  metadata: { creationTime: new Date(Date.now() - ageDays * 864e5).toISOString() },
});

beforeEach(() => { live = {}; writes = 0; });

describe("creator ref", () => {
  it("stamps a new account and returns the code", async () => {
    const out = await saveRef("u", " Maya ", owner(0));
    assert.equal(live.sc_ref, "maya");
    assert.equal(out.ref, "maya");
  });
  it("keeps the first code", async () => {
    const out = await saveRef("u", "second", owner(0, { sc_ref: "first" }));
    assert.equal(out.ref, "first");
    assert.equal(writes, 0);
  });
  it("keeps the first code when another request wrote it meanwhile", async () => {
    live = { sc_ref: "first" };
    assert.equal((await saveRef("u", "second", owner(0))).ref, "first");
  });
  it("does not credit a creator for an existing customer", async () => {
    const out = await saveRef("u", "maya", owner(30));
    assert.equal(out.ref_ineligible, true);
    assert.equal(writes, 0);
  });
  it("rejects junk codes", async () => {
    for (const bad of ["", "a", "-x", "a b", "<script>", "x".repeat(61)]) assert.equal(normalizeRef(bad), null);
    await assert.rejects(saveRef("u", "<x>", owner(0)), { status: 400 });
  });
  it("accepts TikTok as a source", () => assert.equal(normalizeHeard("TikTok"), "tiktok"));
});

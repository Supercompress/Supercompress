/** Creator code hand-off. Run: node --test web/assets/js/creator-ref.test.js */
const { test, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// The browser file is an ES module with a .js name, so load its source as one.
let claimCreatorRef;
before(async () => {
  const source = fs.readFileSync(path.join(__dirname, "dashboard-onboarding.js"), "utf8");
  ({ claimCreatorRef } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`));
});

let ref;
beforeEach(() => {
  ref = "maya";
  globalThis.window = { SCAffiliate: { getRef: () => ref, clearRef: () => { ref = null; } } };
});

test("clears the code once it is saved", async () => {
  let sent;
  await claimCreatorRef(async (url, o) => { sent = [url, JSON.parse(o.body)]; return { ok: true, ref: "maya" }; });
  assert.deepEqual(sent, ["/api/account?op=onboarding-ref", { ref: "maya" }]);
  assert.equal(ref, null);
});
test("keeps the code when the save fails", async () => {
  await claimCreatorRef(async () => { throw new Error("offline"); });
  assert.equal(ref, "maya");
});
test("does not hold up sign-in when the save stalls", async () => {
  await claimCreatorRef(() => new Promise(() => {}), { waitMs: 10 });
  assert.equal(ref, "maya");
});
test("sends nothing without a code", async () => {
  ref = null;
  await claimCreatorRef(async () => assert.fail("should not call the API"));
});

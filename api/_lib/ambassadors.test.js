/** Ambassador program. Run: node --test api/_lib/ambassadors.test.js */
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const users = new Map();
const missing = () => Object.assign(new Error("no user"), { code: "auth/user-not-found" });
const fakeAuth = {
  async getUser(uid) { if (!users.has(uid)) throw missing(); return structuredClone(users.get(uid)); },
  async createUser({ uid, displayName }) {
    if (users.has(uid)) throw Object.assign(new Error("exists"), { code: "auth/uid-already-exists" });
    users.set(uid, { uid, displayName, customClaims: {} });
  },
  async setCustomUserClaims(uid, claims) {
    assert.ok(Buffer.byteLength(JSON.stringify(claims)) <= 1000, "claims over Firebase's 1000 byte cap");
    users.get(uid).customClaims = structuredClone(claims);
  },
  async deleteUser(uid) { users.delete(uid); },
  async listUsers() { return { users: [...users.values()] }; },
};
Object.defineProperty(require("firebase-admin"), "auth", { value: () => fakeAuth, configurable: true });
const amb = require("./ambassadors");
const { freeAllowance } = require("./stripe");

const DAY = 86400;
const NOW = Math.floor(Date.now() / 1000);
const form = { code: "Maya", url: "youtube.com/@maya", pitch: "Videos", payout_email: "Maya@Example.com" };
const person = (uid, claims = {}) => {
  users.set(uid, { uid, email: `${uid}@example.com`, customClaims: claims });
  return users.get(uid);
};
const claims = (uid) => users.get(uid).customClaims;

/** sales: [{ uid, ageDays, paid, refunded?, disputed?, status?, tax? }], one customer each. */
function fakeStripe(sales) {
  const list = (items) => (async function* () { yield* items; })();
  return {
    subscriptions: {
      search: ({ query }) => list(query === "metadata['sc_ref']:'maya'" ? sales.map((s, i) => ({
        id: `sub_${i}`, customer: `cus_${i}`, status: s.status || "active",
        metadata: { plan_id: s.plan || "sc_pro", user_id: s.uid || `u${i}`, sc_ref: "maya" },
      })) : []),
    },
    invoices: {
      list: ({ subscription }) => {
        const i = Number(subscription.slice(4));
        const s = sales[i];
        return list([{
          amount_paid: s.paid, total_excluding_tax: s.paid - (s.tax || 0),
          payments: { data: s.paid ? [{ status: "paid", payment: { payment_intent: `pi_${i}` } }] : [] },
        }]);
      },
    },
    charges: {
      list: ({ customer }) => {
        const i = Number(customer.slice(4));
        const s = sales[i];
        const rate = s.rate || 1;
        return list([
          { payment_intent: `pi_${i}`, status: "succeeded", amount_captured: s.paid * rate, amount_refunded: (s.refunded || 0) * rate, disputed: Boolean(s.disputed), created: NOW - s.ageDays * DAY },
          // A credit top-up by the same customer: must never earn commission.
          { payment_intent: "pi_topup", status: "succeeded", amount_captured: 50_000, amount_refunded: 0, created: NOW - 90 * DAY },
        ]);
      },
    },
  };
}

beforeEach(() => users.clear());

describe("applications", () => {
  it("applies, gets approved with credits, and can be paused", async () => {
    const owner = person("maya-uid", { sc_paywall: 1, sc_credit_balance_usd: 5 });
    const mine = await amb.apply(owner, form);
    assert.equal(mine.status, "pending");
    assert.equal(mine.link, "https://www.supercompress.dev/c/maya");
    assert.equal(mine.payout_email, "maya@example.com");
    assert.equal(freeAllowance(claims("maya-uid")), 0, "no credits before approval");

    const active = await amb.activate("maya", 250);
    assert.equal(active.newly_approved, true);
    assert.equal(freeAllowance(claims("maya-uid")), 250_000_000);
    assert.equal(claims("maya-uid").sc_credit_balance_usd, 5, "wallet untouched");
    assert.equal((await amb.activate("maya", 300)).newly_approved, false);

    await amb.pause("maya");
    assert.equal(freeAllowance(claims("maya-uid")), 0);
    assert.ok((await amb.loadRecord("maya")).e);
    await amb.activate("maya", 300);
    assert.equal((await amb.loadRecord("maya")).e, undefined);
  });

  it("gives a code to one person only, and one code per person", async () => {
    await amb.apply(person("first"), form);
    await assert.rejects(amb.apply(person("second"), form), { status: 409 });
    assert.equal(claims("second").sc_amb, undefined);
    await assert.rejects(amb.apply(await fakeAuth.getUser("first"), { ...form, code: "other" }), { status: 409 });
  });

  it("finishes an application that failed halfway", async () => {
    await fakeAuth.createUser({ uid: "amb_maya" });
    assert.equal((await amb.apply(person("first"), form)).status, "pending");
  });

  it("declining lets that person apply again but never hands their code to someone else", async () => {
    await amb.apply(person("first"), form);
    await amb.decline("maya");
    assert.equal(claims("first").sc_amb, undefined);
    assert.deepEqual(await amb.listAll(fakeStripe([])), []);
    await assert.rejects(amb.activate("maya", 1), { status: 409 });
    await assert.rejects(amb.apply(person("second"), form), { status: 409 });
    assert.equal((await amb.apply(await fakeAuth.getUser("first"), form)).status, "pending");
    await amb.activate("maya", 1);
    await assert.rejects(amb.decline("maya"), { status: 409 });
  });

  it("keeps one application when two are sent at once", async () => {
    const owner = structuredClone(person("first"));
    await amb.apply(owner, form);
    await assert.rejects(amb.apply(owner, { ...form, code: "other" }), { status: 409 }); // stale read
    assert.equal(claims("first").sc_amb.c, "maya");
    assert.deepEqual((await amb.listAll(fakeStripe([]))).map((r) => r.code), ["maya"]);
  });

  it("can pause again after a half-finished pause, and after the account is deleted", async () => {
    await amb.apply(person("first"), form);
    await amb.activate("maya", 5);
    const write = fakeAuth.setCustomUserClaims;
    fakeAuth.setCustomUserClaims = async (uid, c) => {
      if (uid === "amb_maya") throw new Error("offline");
      return write(uid, c);
    };
    await assert.rejects(amb.pause("maya"));
    fakeAuth.setCustomUserClaims = write;
    assert.equal(amb.ambassadorTokens(claims("first")), 0, "credits stop first");
    users.delete("first");
    assert.equal((await amb.pause("maya")).status, "paused");
  });

  it("remembers every pause within the claims cap", async () => {
    await amb.apply(person("first"), { ...form, pitch: "x".repeat(400), url: `https://example.com/${"a".repeat(135)}` });
    for (let i = 0; i < 12; i++) { await amb.activate("maya", 5); await amb.pause("maya"); }
    assert.equal((await amb.loadRecord("maya")).g.length, 11);
  });

  it("rejects bad input and fits long text in any script under the claims cap", async () => {
    const owner = person("x");
    for (const bad of [{ code: "ab" }, { code: "a b c" }, { url: "javascript:alert(1)" }, { url: "nope" }, { pitch: " " }, { payout_email: "x" }]) {
      await assert.rejects(amb.apply(owner, { ...form, ...bad }), { status: 400 }, JSON.stringify(bad));
    }
    await amb.apply(owner, {
      code: "c".repeat(40), pitch: "😀\"\n".repeat(200), url: `https://example.com/${"a".repeat(135)}`,
      payout_email: `${"p".repeat(80)}@example.com`,
    });
    for (const bad of [-1, 1.5, "", null, 1e9]) await assert.rejects(amb.activate("c".repeat(40), bad), { status: 400 });
  });
});

describe("allowance", () => {
  it("adds to Pro and to the grandfathered free tier, and ignores junk", () => {
    const sc_amb = { c: "maya", m: 50 };
    assert.equal(freeAllowance({ sc_amb }), 51_000_000);
    assert.equal(freeAllowance({ sc_amb, sc_pro: "active", sc_pro_end: NOW + DAY }), 150_000_000);
    for (const m of [undefined, -5, "x", NaN]) assert.equal(amb.ambassadorTokens({ sc_amb: { c: "maya", m } }), 0);
  });
});

describe("people who use a link", () => {
  const { saveRef } = require("./onboarding");
  const join = async (uid, code) => {
    users.set(uid, { uid, email: `${uid}@example.com`, customClaims: {}, metadata: { creationTime: new Date().toISOString() } });
    await saveRef(uid, code, await fakeAuth.getUser(uid));
    return claims(uid);
  };
  it("get 5M free for 30 days from an active ambassador, then 1M", async () => {
    await amb.apply(person("maya-uid"), form);
    assert.equal(freeAllowance(await join("early", "maya")), 1_000_000, "not approved yet");
    await amb.activate("maya", 0);
    const fan = await join("fan", "maya");
    assert.equal(fan.sc_ref, "maya");
    assert.equal(freeAllowance(fan), 5_000_000);
    assert.ok(Math.abs(fan.sc_ref_b - NOW - 30 * DAY) < 60);
    assert.equal(freeAllowance({ ...fan, sc_ref_b: NOW - 1 }), 1_000_000);
    assert.equal(freeAllowance({ ...fan, sc_pro: "active", sc_pro_end: NOW + DAY }), 100_000_000, "Pro is unchanged");
    const other = await join("other", "someone");
    assert.deepEqual([other.sc_ref, other.sc_ref_b], ["someone", undefined]);
    await amb.pause("maya");
    assert.equal(freeAllowance(await join("late", "maya")), 1_000_000);
  });
});

describe("earnings", () => {
  const rec = { u: "maya-uid", s: "active", paid: 0 };
  const run = (sales, r = rec) => amb.earnings(fakeStripe(sales), "maya", r);

  it("pays 30% of Pro and holds new payments for 30 days", async () => {
    const e = await run([{ paid: 1000, ageDays: 40 }, { paid: 400, ageDays: 2 }, { paid: 0, ageDays: 1, status: "trialing" }]);
    assert.deepEqual(
      [e.earned_cents, e.pending_cents, e.payable_cents, e.paying, e.trialing, e.customers_paid],
      [420, 120, 300, 2, 1, 2]
    );
  });
  it("drops refunds, disputes, tax, other plans and the ambassador's own subscription", async () => {
    assert.equal((await run([{ paid: 1000, refunded: 1000, ageDays: 40 }])).earned_cents, 0);
    assert.equal((await run([{ paid: 1000, refunded: 500, ageDays: 40 }])).earned_cents, 150);
    assert.equal((await run([{ paid: 1000, disputed: true, ageDays: 40 }])).earned_cents, 0);
    assert.equal((await run([{ paid: 1100, tax: 100, ageDays: 40 }])).earned_cents, 300);
    assert.equal((await run([{ paid: 1000, ageDays: 40, plan: "payg" }])).earned_cents, 0);
    assert.equal((await run([{ paid: 1000, ageDays: 40, uid: "maya-uid" }])).earned_cents, 0);
  });
  it("covers each person's first 12 payments, even if they cancel and come back", async () => {
    const year = Array.from({ length: 14 }, (_, i) => ({ uid: "fan", paid: 1000, ageDays: 40 + i * 30 }));
    const e = await run(year);
    assert.deepEqual([e.earned_cents, e.customers_paid, e.payments.length], [3600, 1, 12]);
    assert.ok(e.payments.every((p) => p.paid_at <= NOW - 40 * DAY - 2 * 30 * DAY + 1), "the newest two are past the 12");
    assert.equal((await run([...year, { uid: "other", paid: 1000, ageDays: 40 }])).earned_cents, 3900);
  });
  it("lists payments without saying who paid", async () => {
    const { payments } = await run([{ paid: 1000, ageDays: 2 }, { paid: 1000, refunded: 1000, ageDays: 1 }]);
    assert.deepEqual(payments.map((p) => Object.keys(p).sort()), [["cents", "paid_at", "ready_at"]]);
    assert.equal(payments[0].ready_at - payments[0].paid_at, 30 * DAY);
  });
  it("uses the invoice currency when the card was charged in another one", async () => {
    assert.equal((await run([{ paid: 1000, ageDays: 40, rate: 150 }])).earned_cents, 300);
  });
  it("stops at the pause date and carries a refund after payout forward", async () => {
    const paused = { ...rec, s: "paused", e: NOW - 50 * DAY };
    assert.equal((await run([{ paid: 1000, ageDays: 60 }, { paid: 1000, ageDays: 40 }], paused)).earned_cents, 300);
    const resumed = { ...rec, g: [[NOW - 50 * DAY, NOW - 35 * DAY]] };
    assert.equal((await run([{ paid: 1000, ageDays: 60 }, { paid: 1000, ageDays: 40 }, { paid: 1000, ageDays: 33 }], resumed)).earned_cents, 600);
    const e = await run([{ paid: 1000, refunded: 1000, ageDays: 60 }], { ...rec, paid: 300 });
    assert.deepEqual([e.balance_cents, e.payable_cents], [-300, 0]);
  });
});

describe("first sale email", () => {
  const sent = [];
  const mail = require("./mail");
  const invoice = { id: "in_1", amount_paid: 1000, parent: { subscription_details: { subscription: "sub_0" } } };
  const stripeWith = (meta, count = 1) => ({
    subscriptions: { retrieve: async () => ({ id: "sub_0", metadata: { plan_id: "sc_pro", user_id: "fan", sc_ref: "maya", ...meta } }) },
    invoices: { list: () => (async function* () { for (let i = 0; i < count; i++) yield { amount_paid: 1000 }; yield { amount_paid: 0 }; })() },
  });
  it("goes to the ambassador once, for the first payment only", async () => {
    mail.sendViaResend = async (m) => { sent.push(m); return { ok: true }; };
    await amb.apply(person("maya-uid"), form);
    assert.equal(await amb.notifyFirstSale(stripeWith(), invoice), null, "not approved yet");
    await amb.activate("maya", 0);
    await amb.notifyFirstSale(stripeWith(), invoice);
    await amb.notifyFirstSale(stripeWith({}, 2), invoice);
    await amb.notifyFirstSale(stripeWith({ user_id: "maya-uid" }), invoice);
    await amb.notifyFirstSale(stripeWith({ sc_ref: "nobody" }), invoice);
    await amb.notifyFirstSale(stripeWith(), { ...invoice, amount_paid: 0 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "maya-uid@example.com");
    assert.match(sent[0].subject, /\$3\.00/);
  });
});

describe("payouts", () => {
  it("records once, and never more than is payable", async () => {
    await amb.apply(person("maya-uid"), form);
    await amb.activate("maya", 0);
    const stripe = fakeStripe([{ paid: 2000, ageDays: 40 }]);
    await assert.rejects(amb.recordPayout(stripe, "maya", 601, 0), { status: 409 });
    assert.equal((await amb.recordPayout(stripe, "maya", 300, 0)).paid_out_cents, 300);
    await assert.rejects(amb.recordPayout(stripe, "maya", 300, 0), { status: 409 }, "double click");
    assert.equal((await amb.recordPayout(stripe, "maya", 300, 300)).paid_out_cents, 600);
  });
  it("lists everyone with signup counts", async () => {
    await amb.apply(person("maya-uid"), form);
    person("fan", { sc_ref: "maya" });
    const [row] = await amb.listAll(fakeStripe([]));
    assert.deepEqual([row.code, row.signups, row.email, row.stats], ["maya", 1, "maya-uid@example.com", null]);
  });
});

describe("dashboard numbers", () => {
  const audience = require("./ambassador-audience");
  const join = async () => { await amb.apply(person("maya-uid"), form); await amb.activate("maya", 0); };
  beforeEach(() => audience.resetForTests());

  it("counts visitors for active codes only, by channel, and survives a flush", async () => {
    await amb.apply(person("maya-uid"), form);
    assert.equal(await audience.recordVisit({ ref: "maya", ip: "1" }), false, "not approved yet");
    audience.resetForTests();
    await amb.activate("maya", 0);
    assert.equal(await audience.recordVisit({ ref: "Maya", source: "youtube", ip: "1" }), true);
    assert.equal(await audience.recordVisit({ ref: "maya", source: "<script>", ip: "2" }), true);
    assert.equal(await audience.recordVisit({ ref: "maya", ip: "3", agent: "Twitterbot/1.0" }), false);
    assert.equal(await audience.recordVisit({ ref: "nobody", ip: "1" }), false);
    assert.equal((await audience.visits("maya")).total, 2, "counts show before they are written");
    await audience.flush();
    await audience.recordVisit({ ref: "maya", source: "youtube", ip: "4" });
    await audience.flush();
    const v = await audience.visits("maya");
    assert.deepEqual([v.total, v.days.length, v.days.at(-1).n, v.sources], [3, 30, 3, [{ name: "youtube", n: 2 }]]);
    assert.ok(!JSON.stringify(claims("ambv_maya")).includes("script"));
  });
  it("caps repeats from one address", async () => {
    await join();
    for (let i = 0; i < 20; i++) await audience.recordVisit({ ref: "maya", ip: "9" });
    assert.equal((await audience.visits("maya")).total, 5);
  });
  it("keeps a month of daily counts under the claims cap and drops older days", async () => {
    await join();
    const day = Math.floor(Date.now() / 86_400_000);
    users.set("ambv_maya", { uid: "ambv_maya", customClaims: { sc_amb_v: {
      t: 9e6, d: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [day - 31 + i, 99999])),
      s: Object.fromEntries(audience.SOURCES.map((k) => [k, 999999])),
    } } });
    await audience.recordVisit({ ref: "maya", ip: "1" });
    await audience.flush();
    const d = claims("ambv_maya").sc_amb_v.d;
    assert.deepEqual([d[day], Object.keys(d).length], [1, 30]);
  });
  it("counts signups by day without the ambassador's own account", async () => {
    await join();
    const at = (ago) => ({ creationTime: new Date(Date.now() - ago * DAY * 1000).toUTCString() });
    for (const [uid, ago] of [["a", 0], ["b", 3], ["c", 90], ["maya-uid", 0]]) {
      users.set(uid, { ...(users.get(uid) || { uid }), metadata: at(ago), customClaims: { ...(users.get(uid)?.customClaims || {}), sc_ref: "maya" } });
    }
    const s = await audience.signups("maya", "maya-uid");
    assert.deepEqual([s.total, s.days.at(-1).n, s.days.at(-4).n], [3, 1, 1]);
  });
  it("shows each customer's progress without saying who they are", async () => {
    const { customers } = await amb.earnings(fakeStripe([
      { uid: "fan", paid: 1000, ageDays: 70, status: "canceled" }, { uid: "fan", paid: 1000, ageDays: 2 },
      { uid: "new", paid: 0, ageDays: 1, status: "trialing" },
    ]), "maya", { u: "maya-uid", s: "active" });
    assert.deepEqual(customers, [
      { since: 0, status: "paying", payments: 2, cents: 600 },
      { since: 0, status: "trial", payments: 0, cents: 0 },
    ]);
  });
  it("keeps the last 12 payouts and the full total within the claims cap", async () => {
    await amb.apply(person("maya-uid"), { ...form, pitch: "x".repeat(400), url: `https://example.com/${"a".repeat(135)}` });
    await amb.activate("maya", 0);
    const stripe = fakeStripe([{ paid: 100000, ageDays: 40 }]);
    for (let i = 0; i < 14; i++) await amb.recordPayout(stripe, "maya", 100, i * 100);
    const rec = await amb.loadRecord("maya");
    assert.deepEqual([rec.paid, amb.publicRecord("maya", rec).payouts.length], [1400, 12]);
  });
});

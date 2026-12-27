"use strict";

/**
 * The gateway and the API app are two processes that both move one account's money. Here each is
 * a worker thread with its own modules, locks and environment, over one Firebase Auth stand-in
 * that has latency and, like the real one, no conditional writes.
 */
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const Module = require("node:module");

const UID = "u1";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n) => Math.round(n * 1e6) / 1e6;

if (!isMainThread) runWorker();
else runTests();

/** firebase-admin over messages to the main thread, which holds the users. */
function remoteAuth() {
  let n = 0;
  const open = new Map();
  parentPort.on("message", ({ id, result, code }) => {
    if (!open.has(id)) return;
    const { resolve, reject } = open.get(id);
    open.delete(id);
    if (code) reject(Object.assign(new Error(code), { code }));
    else resolve(result);
  });
  const call = (op) => (...args) =>
    new Promise((resolve, reject) => {
      open.set(++n, { resolve, reject });
      parentPort.postMessage({ id: n, op, args });
    });
  return Object.fromEntries(["getUser", "getUsers", "createUser", "setCustomUserClaims"].map((op) => [op, call(op)]));
}

async function runWorker() {
  const auth = remoteAuth();
  const load = Module._load;
  Module._load = (id, ...rest) => (id === "firebase-admin" ? { apps: [{}], auth: () => auth } : load(id, ...rest));
  const { role, writes, everyMs } = workerData;
  const me = `${role}${Math.random().toString(36).slice(2, 8)}`;
  const done = { charged: 0, debited: 0, credited: 0, confirmed: 0, failed: 0 };
  const confirm = (kind, usd) => {
    done[kind] = round(done[kind] + usd);
    done.confirmed++;
  };
  const jobs = [];
  if (role === "gateway") {
    const billing = require("./cp-billing").createCreditBilling();
    const one = async () => {
      const h = await billing.hold(UID, 0.01);
      try {
        confirm("charged", (await billing.settle(h.id, 0.01, { on_recovered: (usd) => confirm("charged", usd) })).charged_usd);
      } catch {
        /* retried by drain() */
      }
    };
    for (let i = 0; i < writes; i++) {
      jobs.push(one().catch(() => done.failed++));
      await wait(everyMs * (0.5 + Math.random()));
    }
    await Promise.all(jobs);
    await billing.drain();
  } else {
    const { applyUsageAndBurn, creditBalance } = require("./billing-ledger");
    const one = async (i) => {
      const { customClaims: claims } = await auth.getUser(UID);
      if (i % 10 === 5) {
        const r = await creditBalance({ uid: UID, creditUsd: 10, creditKey: `cs_${me}_${i}`, claims });
        confirm("credited", r.credit_usd);
      } else {
        const r = await applyUsageAndBurn({
          uid: UID, tokensIn: 100_000, tokensOut: 1, tokensSaved: 99_999, claims, requestId: `req_${me}_${i}`,
        });
        confirm("debited", r.burned_micros / 1e6);
      }
    };
    for (let i = 0; i < writes; i++) {
      jobs.push(one(i).catch(() => done.failed++));
      await wait(everyMs * (0.5 + Math.random()));
    }
    await Promise.all(jobs);
  }
  parentPort.postMessage({ done });
}

function runTests() {
  const { test } = require("node:test");
  const assert = require("node:assert/strict");

  const month = new Date().toISOString().slice(0, 7);
  const account = (usd) => ({
    sc_plan: "payg", sc_metered: false, sc_pro: "active", sc_credit_balance_usd: usd,
    sc_usage: { month, tokens_in: 900_000_000, requests: 1 },
  });

  function store(users, latencyMs = () => 0) {
    const missing = () => Object.assign(new Error("no user"), { code: "auth/user-not-found" });
    const view = (uid) => ({ uid, customClaims: structuredClone(users.get(uid)) });
    const ops = {
      getUser(uid) {
        if (!users.has(uid)) throw missing();
        return view(uid);
      },
      getUsers: (ids) => ({ users: ids.filter((i) => users.has(i.uid)).map((i) => view(i.uid)), notFound: [] }),
      createUser({ uid, disabled }) {
        assert.equal(disabled, true);
        if (users.has(uid)) throw Object.assign(new Error("exists"), { code: "auth/uid-already-exists" });
        users.set(uid, {});
      },
      setCustomUserClaims(uid, claims) {
        assert.ok(JSON.stringify(claims).length <= 1000, "claims over Firebase's limit");
        if (!users.has(uid)) throw missing();
        users.set(uid, structuredClone(claims));
      },
    };
    return Object.fromEntries(Object.entries(ops).map(([op, fn]) => [op, async (...args) => {
      await wait(latencyMs() / 2);
      try {
        return fn(...args);
      } finally {
        await wait(latencyMs() / 2);
      }
    }]));
  }

  async function simulate({ roles, writes, everyMs, latencyMs }) {
    const users = new Map([[UID, account(50)]]);
    const auth = store(users, latencyMs);
    const total = { charged: 0, debited: 0, credited: 0, confirmed: 0, failed: 0 };
    await Promise.all(roles.map((role) => new Promise((resolve, reject) => {
      const env = { ...process.env, SC_API_SURFACE: role === "gateway" ? "gateway" : "api", SUPERCOMPRESS_USE_FIRESTORE: "0", SC_CP_FEE_PCT: "0" };
      const worker = new Worker(__filename, { workerData: { role, writes, everyMs }, env, stdout: false });
      worker.on("error", reject);
      worker.on("message", async ({ id, op, args, done }) => {
        if (done) {
          for (const k of Object.keys(total)) total[k] = round(total[k] + done[k]);
          await worker.terminate();
          return resolve();
        }
        try {
          worker.postMessage({ id, result: await auth[op](...args) });
        } catch (err) {
          worker.postMessage({ id, code: err.code || String(err.message) });
        }
      });
    })));
    const left = round(users.get(UID).sc_credit_balance_usd - (users.get(`sc_gw_${UID}`)?.sc_cp_spent_usd || 0));
    const expected = round(50 + total.credited - total.debited - total.charged);
    return { ...total, left, expected, off_usd: round(left - expected), users };
  }

  // node api/_lib/gateway-spend.test.js --sim api,gateway 30 500   (real latencies; prints the result)
  if (process.argv[2] === "--sim") {
    const [roles, writes, everyMs] = process.argv.slice(3);
    simulate({ roles: roles.split(","), writes: +writes, everyMs: +everyMs, latencyMs: () => 40 + Math.random() * 20 })
      .then(({ users, ...r }) => console.log(JSON.stringify(r)));
    return;
  }

  test("two processes moving one account's money lose no charge, no debit and no top-up", async () => {
    const r = await simulate({ roles: ["gateway", "api"], writes: 60, everyMs: 50, latencyMs: () => 4 + Math.random() * 2 });
    assert.equal(r.failed, 0);
    assert.equal(r.confirmed, 120);
    assert.ok(r.charged > 0 && r.debited > 0 && r.credited > 0);
    assert.equal(r.left, r.expected);
    assert.equal(r.users.get(UID).sc_cp_day, undefined, "the gateway leaves the account's own claims alone");
  });

  const users = new Map();
  const load = Module._load;
  const fake = store(users);
  Module._load = (id, ...rest) => (id === "firebase-admin" ? { apps: [{}], auth: () => fake } : load(id, ...rest));
  process.env.SUPERCOMPRESS_USE_FIRESTORE = "0";
  const { createCreditBilling } = require("./cp-billing");
  const { applyUsageAndBurn, creditBalance, patchUserClaims } = require("./billing-ledger");
  const { withGatewaySpend } = require("./gateway-spend");
  const reset = (usd) => {
    users.clear();
    users.set(UID, account(usd));
  };
  const spend = async (usd) => {
    const billing = createCreditBilling({ env: { SC_CP_FEE_PCT: "0" } });
    return (await billing.settle((await billing.hold(UID, usd)).id, usd)).charged_usd;
  };
  const burn = (tokensIn, requestId) =>
    applyUsageAndBurn({ uid: UID, tokensIn, tokensOut: 1, tokensSaved: 0, claims: users.get(UID), requestId: `request_${requestId}` });

  test("compression cannot spend what the gateway has spent, and the reverse", async () => {
    reset(1);
    assert.equal(await spend(0.95), 0.95);
    assert.equal(users.get(UID).sc_credit_balance_usd, 1, "the account's own record is not written");
    await assert.rejects(burn(1_000_000, "a"), (e) => e.code === "credits_exhausted" && e.payload.credit_balance_usd === 0.05);
    const r = await burn(300_000, "b");
    assert.equal(r.ledger.credit_balance_micros, 20_000);
    assert.equal(users.get(UID).sc_credit_balance_usd, 0.97);
    assert.equal(await spend(5), 0.02);
    await assert.rejects(spend(0.01), (e) => e.code === "credits_required");
    // Tokens still inside an allowance cost nothing, so an empty balance does not stop them.
    users.set(UID, { ...users.get(UID), sc_usage: { month, tokens_in: 0 } });
    assert.equal((await burn(1000, "c")).burned_micros, 0);
  });

  test("a top-up after gateway spend adds in full, and reports what can be spent", async () => {
    reset(5);
    await spend(5);
    const r = await creditBalance({ uid: UID, creditUsd: 10, creditKey: "cs_1", claims: users.get(UID) });
    assert.equal(r.balance, 10);
    assert.equal(users.get(UID).sc_credit_balance_usd, 15);
    assert.equal((await withGatewaySpend(UID, users.get(UID))).sc_credit_balance_usd, 10);
  });

  test("credit both apps spend at the same moment is owed, and the next top-up pays it", async () => {
    reset(1);
    const billing = createCreditBilling({ env: { SC_CP_FEE_PCT: "0" } });
    const { id } = await billing.hold(UID, 1);
    // Compression checks and burns after the gateway read the credit, before its charge is written.
    const { getUser } = fake;
    let raced = false;
    fake.getUser = async (uid) => {
      if (uid === `sc_gw_${UID}` && !raced) {
        raced = true;
        await burn(1_000_000, "race");
      }
      return getUser(uid);
    };
    try {
      assert.equal((await billing.settle(id, 1)).charged_usd, 1);
    } finally {
      fake.getUser = getUser;
    }
    assert.ok(raced);
    assert.equal(users.get(UID).sc_credit_balance_usd, 0.9);
    await assert.rejects(spend(0.01), (e) => e.code === "credits_required");
    await assert.rejects(burn(300_000, "after"), (e) => e.code === "credits_exhausted");
    await creditBalance({ uid: UID, creditUsd: 10, creditKey: "cs_2", claims: users.get(UID) });
    assert.equal((await withGatewaySpend(UID, users.get(UID))).sc_credit_balance_usd, 9.9);
  });

  test("an account the gateway never charged reads as it always did", async () => {
    reset(7);
    assert.equal(await withGatewaySpend(UID, users.get(UID)), users.get(UID));
    assert.equal((await createCreditBilling().claims(UID)).sc_credit_balance_usd, 7);
    assert.equal(users.size, 1, "reading creates nothing");
  });

  test("a gateway record that cannot be read stops spending instead of counting as zero", async (t) => {
    t.mock.method(console, "error", () => {});
    reset(5);
    await spend(5);
    const read = fake.getUser;
    fake.getUser = async (uid) => {
      if (uid.startsWith("sc_gw_")) throw Object.assign(new Error("down"), { code: "auth/internal-error" });
      return read(uid);
    };
    try {
      await assert.rejects(burn(1000, "x"), (e) => e.code === "billing_unavailable");
    } finally {
      fake.getUser = read;
    }
    assert.equal(users.get(UID).sc_credit_balance_usd, 5);
  });

  test("the first charges of an account can arrive together", async () => {
    reset(5);
    const billing = createCreditBilling({ env: { SC_CP_FEE_PCT: "0" } });
    const holds = await Promise.all([1, 1, 1].map((usd) => billing.hold(UID, usd)));
    await Promise.all(holds.map((h) => billing.settle(h.id, 1)));
    assert.equal(users.get(`sc_gw_${UID}`).sc_cp_spent_usd, 3);
  });

  test("compress, billing and usage all show and spend what the gateway left", async (t) => {
    for (const level of ["warn", "error", "log"]) t.mock.method(console, level, () => {});
    const owner = () => ({ uid: UID, email: "user@example.com", customClaims: structuredClone(users.get(UID)) });
    const stub = (rel, over) => Object.assign(require(rel), over);
    let recorded = 0;
    let recharge = { ok: false, error: "declined" };
    stub("./firebase-key-store", {
      authenticateKey: async () => ({ user: {}, owner: owner(), ownerUid: UID, keyId: "k" }),
      recordUsage: async () => (recorded++, { tokens_in: 1 }),
    });
    stub("./auth", { verifyUser: async () => ({ uid: UID, email: "user@example.com" }) });
    stub("./stripe", { attemptAutoRecharge: async () => recharge });
    stub("./store", {
      loadStore: async () => ({ subscriptions: { [UID]: { plan_id: "payg", status: "active" } } }),
      loadCodingAgentUsage: async () => ({}),
      loadAgentPluginLink: async () => ({ linked: false }),
    });
    const call = async (rel, req) => {
      const out = {};
      const res = {
        setHeader() {},
        status(code) { out.status = code; return res; },
        json(body) { out.body = body; return res; },
        end() {},
      };
      await require(rel)({ method: "GET", query: {}, socket: {}, headers: { authorization: "Bearer sc_live_x", "x-api-key": "sc_live_x" }, ...req }, res);
      return out;
    };
    const compress = () => call("../v1/compress", { method: "POST", body: { context: "line of evidence\n".repeat(50), query: "evidence", log: false } });

    reset(5);
    await spend(4);
    assert.equal((await call("../billing", {})).body.credit_balance_usd, 1);
    assert.equal((await call("../account", { query: { op: "usage" } })).body.credit_balance_usd, 1);
    assert.equal((await compress()).status, 200);

    await spend(1);
    assert.equal((await call("../billing", {})).body.limit_reached, true);
    recorded = 0;
    const broke = await compress();
    assert.equal(broke.status, 402);
    assert.equal(broke.body.code, "credits_exhausted");
    assert.equal(recorded, 0);

    // The card is charged and the credit lands: this same call goes through.
    users.get(UID).sc_auto_recharge = true;
    recharge = { ok: true, balance: 10 };
    assert.equal((await compress()).status, 200);
  });

  test("the gateway process is refused if it tries to write an account's own claims", async () => {
    reset(5);
    process.env.SC_API_SURFACE = "gateway";
    try {
      await assert.rejects(patchUserClaims(UID, (c) => c), /must not write account claims/);
    } finally {
      delete process.env.SC_API_SURFACE;
    }
  });
}

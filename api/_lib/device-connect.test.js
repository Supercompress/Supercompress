/** Device connect with Firestore off, plus session revocation. Run: node --test api/_lib/device-connect.test.js */
const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");

delete process.env.SUPERCOMPRESS_USE_FIRESTORE;
const users = new Map();
let verify = async () => ({ uid: "owner" });
let verifyArgs = null;
const fakeAuth = {
  verifyIdToken: async (...args) => { verifyArgs = args; return verify(...args); },
  getUser: async (uid) => {
    if (!users.has(uid)) throw Object.assign(new Error("nope"), { code: "auth/user-not-found" });
    return structuredClone(users.get(uid));
  },
  createUser: async ({ uid }) => { users.set(uid, { uid, customClaims: {}, metadata: {} }); },
  setCustomUserClaims: async (uid, claims) => { users.get(uid).customClaims = structuredClone(claims); },
  updateUser: async () => {},
  deleteUser: async (uid) => { users.delete(uid); },
};
Object.defineProperty(admin, "apps", { value: [{}], configurable: true });
Object.defineProperty(admin, "auth", { value: () => fakeAuth, configurable: true });
Object.defineProperty(admin, "firestore", {
  value: () => { throw new Error("Firestore must not be touched while disabled"); },
  configurable: true,
});

const connect = require("./auth-connect");
const { verifyUser } = require("./auth");
const account = require("../account");

function call(method, { code, token = "t", ip = "1.1.1.1" }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      status(c) { this.statusCode = c; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
      send(body) { this.end(body); },
      end(raw) { resolve({ status: this.statusCode, body: raw ? JSON.parse(raw) : null }); },
    };
    Promise.resolve(account({
      method, url: "/api/connect-device", socket: {},
      query: { op: "connect-device", ...(method === "GET" ? { code } : {}) },
      headers: { "x-forwarded-for": ip, authorization: `Bearer ${token}` },
      body: method === "POST" ? { code } : undefined,
    }, res)).catch(reject);
  });
}
const ownedKeys = () => [...users.values()].filter((u) => u.customClaims?.sc_api_key);

beforeEach(() => {
  users.clear();
  users.set("owner", { uid: "owner", customClaims: {}, metadata: {} });
  users.set("other", { uid: "other", customClaims: {}, metadata: {} });
  verify = async (token) => ({ uid: token === "other" ? "other" : "owner" });
});
after(() => setImmediate(() => process.exit()));

test("connect links once: retries reuse the key and the CLI takes it a single time", async () => {
  const code = "aa".repeat(16);
  assert.equal((await call("GET", { code })).body.status, "waiting");
  const [a, b] = await Promise.all([call("POST", { code }), call("POST", { code })]);
  assert.equal(a.status, 200);
  assert.equal(a.body.secret, b.body.secret);
  const polled = await call("GET", { code });
  assert.equal(polled.body.status, "linked");
  assert.equal(polled.body.secret, a.body.secret);
  const again = await call("GET", { code });
  assert.equal(again.body.status, "consumed");
  assert.equal(again.body.secret, null);
  assert.equal((await call("POST", { code })).body.secret, a.body.secret);
  assert.equal(ownedKeys().length, 1);
});

test("another account cannot take over a used code", async () => {
  const code = "bb".repeat(16);
  assert.equal((await call("POST", { code })).status, 200);
  assert.equal((await call("POST", { code, token: "other" })).status, 409);
  assert.equal(ownedKeys().length, 1);
});

test("a failed link store revokes the key it minted and allows a retry", async () => {
  const code = "cc".repeat(16);
  const mint = () => connect.createAuthPluginKey("owner", "Coding agent", { maxKeys: 10 });
  process.env.SUPERCOMPRESS_USE_FIRESTORE = "1";
  try {
    await assert.rejects(connect.linkDeviceOnce(code, "owner", { mint }));
  } finally {
    delete process.env.SUPERCOMPRESS_USE_FIRESTORE;
  }
  assert.equal(ownedKeys().length, 0);
  const ok = await connect.linkDeviceOnce(code, "owner", { mint });
  assert.ok(ok.secret.startsWith("sc_live_"));
  assert.equal(ownedKeys().length, 1);
});

test("verifyUser checks revocation; revoked is 401, an auth outage is 503", async () => {
  const req = { headers: { authorization: "Bearer tok" } };
  await verifyUser(req);
  assert.deepEqual(verifyArgs, ["tok", true]);
  for (const [code, status] of [["auth/id-token-revoked", 401], ["auth/id-token-expired", 401], ["auth/user-disabled", 401], ["auth/internal-error", 503]]) {
    verify = async () => { throw Object.assign(new Error(code), { code }); };
    await assert.rejects(verifyUser(req), (e) => e.status === status, code);
  }
});

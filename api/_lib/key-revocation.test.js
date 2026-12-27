"use strict";

const { it } = require("node:test");
const assert = require("node:assert/strict");

/** A Firebase Auth stand-in, shared by the API app and the gateway in production. */
const users = new Map();
let offline = false;
const auth = {
  async getUser(uid) {
    if (offline) throw Object.assign(new Error("network"), { code: "app/network-error" });
    if (!users.has(uid)) throw Object.assign(new Error("no user"), { code: "auth/user-not-found" });
    return users.get(uid);
  },
};
const stub = (file, exports) => {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub("firebase-admin", { auth: () => auth });
stub("./auth", { initFirebaseAdmin: () => true });
process.env.SUPERCOMPRESS_USE_FIRESTORE = "0";

const { hashApiKey } = require("./keys");
const { authenticateKey } = require("./firebase-key-store");

function addKey(id) {
  const secret = `sc_live_${id}_0123456789abcdef0123456789abcdef`;
  users.set(id, { uid: id, disabled: false, customClaims: { sc_api_key: true, sc_owner: "owner", sc_hash: hashApiKey(secret) } });
  return secret;
}
users.set("owner", { uid: "owner", customClaims: {} });

it("a key revoked by another process stops working here at once", async () => {
  for (const revoke of [(id) => users.delete(id), (id) => (users.get(id).disabled = true)]) {
    const id = `sck_${Math.random().toString(16).slice(2, 12)}`;
    const secret = addKey(id);
    assert.equal((await authenticateKey(secret)).ownerUid, "owner");
    revoke(id);
    await assert.rejects(authenticateKey(secret), (e) => e.status === 401);
  }
});

it("a Firebase outage is a 503, not an invalid key", async () => {
  const secret = addKey("sck_outage1");
  await authenticateKey(secret);
  offline = true;
  try {
    await assert.rejects(authenticateKey(secret), (e) => e.status !== 401);
  } finally {
    offline = false;
  }
});

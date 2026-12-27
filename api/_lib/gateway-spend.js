"use strict";

/**
 * Gateway spend lives in its own record: a disabled Auth user, uid sc_gw_<account uid>, that
 * only the gateway process writes. Its claims:
 *
 *   sc_cp_spent_usd  everything the gateway ever charged this account
 *   sc_cp_day        today's spend, and the tags of the newest charges
 *   sc_cp_cap        the daily cap the account set for itself
 *
 * The account's own record holds credit added minus compression charges, and only the API app
 * writes it. Auth claims have no conditional writes, so two apps writing one record undo each
 * other's changes; with one writer per record they cannot.
 *
 * Spendable balance = sc_credit_balance_usd - sc_cp_spent_usd. Anything that shows the balance
 * or spends it must subtract. No record means nothing spent. Never delete a record while its
 * account exists: that hands back everything the gateway charged.
 */

const PREFIX = "sc_gw_";

const round = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;
const gatewayUid = (uid) => `${PREFIX}${uid}`;
const isGatewayUid = (uid) => String(uid || "").startsWith(PREFIX);
const spentUsd = (record) => Math.max(0, Number(record?.sc_cp_spent_usd) || 0);

/** The account's claims with the spendable balance in place of the stored one. For reading only. */
function applyGatewaySpend(claims, record) {
  const spent = spentUsd(record);
  if (!spent || claims?.sc_credit_balance_usd == null) return claims;
  return {
    ...claims,
    sc_credit_balance_usd: Math.max(0, round(Number(claims.sc_credit_balance_usd) - spent)),
  };
}

function auth() {
  if (!require("./auth").initFirebaseAdmin()) throw unavailable();
  return require("firebase-admin").auth();
}

function unavailable() {
  return Object.assign(new Error("Billing unavailable. Try again shortly."), {
    code: "billing_unavailable",
    status: 503,
  });
}

/** The record's claims; {} when the gateway never charged this account. A failed read throws. */
async function readGatewayRecord(uid) {
  try {
    return (await auth().getUser(gatewayUid(uid))).customClaims || {};
  } catch (err) {
    if (err?.code === "auth/user-not-found") return {};
    console.error("[cp] gateway spend unreadable", err?.code || err?.message);
    throw unavailable();
  }
}

/** applyGatewaySpend, reading the record only when there is a balance to subtract from. */
async function withGatewaySpend(uid, claims) {
  if (!(Number(claims?.sc_credit_balance_usd) > 0)) return claims;
  return applyGatewaySpend(claims, await readGatewayRecord(uid));
}

/** Both records in one call. Throws auth/user-not-found when the account itself is gone. */
async function readAccount(uid) {
  const { users } = await auth().getUsers([{ uid }, { uid: gatewayUid(uid) }]);
  const claimsOf = (id) => users.find((u) => u.uid === id)?.customClaims || {};
  if (!users.some((u) => u.uid === uid)) {
    throw Object.assign(new Error("No such account"), { code: "auth/user-not-found" });
  }
  return { claims: claimsOf(uid), record: claimsOf(gatewayUid(uid)) };
}

/** Change the record, creating it on the account's first charge. Gateway process only. */
async function patchGatewayRecord(uid, mutator) {
  const { patchUserClaims } = require("./billing-ledger");
  const id = gatewayUid(uid);
  try {
    return await patchUserClaims(id, mutator);
  } catch (err) {
    if (err?.code !== "auth/user-not-found") throw err;
  }
  try {
    await auth().createUser({ uid: id, disabled: true, displayName: "Gateway spend" });
  } catch (err) {
    if (err?.code !== "auth/uid-already-exists") throw err;
  }
  return patchUserClaims(id, mutator);
}

module.exports = {
  gatewayUid,
  isGatewayUid,
  spentUsd,
  applyGatewaySpend,
  readGatewayRecord,
  withGatewaySpend,
  readAccount,
  patchGatewayRecord,
};

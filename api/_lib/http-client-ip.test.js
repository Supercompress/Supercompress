"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { clientIp } = require("./http");

const req = (headers) => ({ headers, socket: { remoteAddress: "10.0.0.9" } });
const saved = { fly: process.env.FLY_APP_NAME, surface: process.env.SC_API_SURFACE };

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("clientIp", () => {
  afterEach(() => {
    restore("FLY_APP_NAME", saved.fly);
    restore("SC_API_SURFACE", saved.surface);
  });

  it("on the Fly gateway, trusts Fly-Client-IP over a client-sent X-Forwarded-For", () => {
    process.env.FLY_APP_NAME = "supercompress-gateway";
    process.env.SC_API_SURFACE = "gateway";
    const ip = clientIp(req({ "x-forwarded-for": "1.2.3.4, 203.0.113.7", "fly-client-ip": "203.0.113.7" }));
    assert.equal(ip, "203.0.113.7");
  });

  it("on supercompress-api (behind Vercel rewrites), uses the Vercel-set X-Forwarded-For, not the shared Vercel egress in Fly-Client-IP", () => {
    process.env.FLY_APP_NAME = "supercompress-api";
    delete process.env.SC_API_SURFACE;
    const ip = clientIp(req({ "x-forwarded-for": "198.51.100.2, 76.76.21.9", "fly-client-ip": "76.76.21.9" }));
    assert.equal(ip, "198.51.100.2");
  });

  it("off Fly, ignores a forged Fly-Client-IP and uses X-Forwarded-For", () => {
    delete process.env.FLY_APP_NAME;
    process.env.SC_API_SURFACE = "gateway";
    const ip = clientIp(req({ "x-forwarded-for": "198.51.100.2", "fly-client-ip": "1.1.1.1" }));
    assert.equal(ip, "198.51.100.2");
  });

  it("falls back to the socket address", () => {
    delete process.env.FLY_APP_NAME;
    assert.equal(clientIp(req({})), "10.0.0.9");
  });
});

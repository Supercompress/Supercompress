"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { clientIp } = require("./http");

const req = (headers) => ({ headers, socket: { remoteAddress: "10.0.0.9" } });
const saved = process.env.FLY_APP_NAME;

describe("clientIp", () => {
  afterEach(() => {
    if (saved === undefined) delete process.env.FLY_APP_NAME;
    else process.env.FLY_APP_NAME = saved;
  });

  it("on Fly, trusts Fly-Client-IP over a client-sent X-Forwarded-For", () => {
    process.env.FLY_APP_NAME = "supercompress-gateway";
    const ip = clientIp(req({ "x-forwarded-for": "1.2.3.4, 203.0.113.7", "fly-client-ip": "203.0.113.7" }));
    assert.equal(ip, "203.0.113.7");
  });

  it("off Fly, ignores a forged Fly-Client-IP and uses X-Forwarded-For", () => {
    delete process.env.FLY_APP_NAME;
    const ip = clientIp(req({ "x-forwarded-for": "198.51.100.2", "fly-client-ip": "1.1.1.1" }));
    assert.equal(ip, "198.51.100.2");
  });

  it("falls back to the socket address", () => {
    delete process.env.FLY_APP_NAME;
    assert.equal(clientIp(req({})), "10.0.0.9");
  });
});

#!/usr/bin/env node
/**
 * Guard: www must proxy Firebase auth handler + allow auth iframes in CSP.
 * Without this, Google sign-in flakes when browsers block third-party cookies.
 */
const fs = require("fs");
const path = require("path");

const vercelPath = path.join(__dirname, "..", "vercel.json");
const raw = fs.readFileSync(vercelPath, "utf8");
const vercel = JSON.parse(raw);

const rewrites = vercel.rewrites || [];
const authRewrite = rewrites.find(
  (r) =>
    String(r.source || "") === "/__/auth/:path*" &&
    String(r.destination || "").includes("supercompress.firebaseapp.com/__/auth/")
);
if (!authRewrite) {
  console.error("FAIL: missing vercel rewrite /__/auth/:path* → supercompress.firebaseapp.com");
  process.exit(1);
}

const softIdx = rewrites.findIndex((r) => String(r.source || "") === "/api/:path*");
const authIdx = rewrites.findIndex((r) => String(r.source || "") === "/__/auth/:path*");
if (softIdx !== -1 && authIdx > softIdx) {
  console.error("FAIL: /__/auth rewrite must appear before /api/:path* soft-probe");
  process.exit(1);
}

const headers = vercel.headers || [];
let csp = "";
for (const block of headers) {
  for (const h of block.headers || []) {
    if (String(h.key || "").toLowerCase() === "content-security-policy") {
      csp = String(h.value || "");
    }
  }
}
if (!csp.includes("frame-src")) {
  console.error("FAIL: CSP missing frame-src");
  process.exit(1);
}
if (!/frame-src[^;]*'self'/.test(csp) || !/frame-src[^;]*\*\.firebaseapp\.com/.test(csp)) {
  console.error("FAIL: CSP frame-src must allow 'self' and https://*.firebaseapp.com for Google auth");
  process.exit(1);
}
// Firebase Auth loads https://apis.google.com/js/api.js for the Google sign-in iframe.
if (!/script-src[^;]*https:\/\/apis\.google\.com/.test(csp)) {
  console.error("FAIL: CSP script-src must allow https://apis.google.com for Google sign-in");
  process.exit(1);
}
if (!/connect-src[^;]*https:\/\/apis\.google\.com/.test(csp)) {
  console.error("FAIL: CSP connect-src must allow https://apis.google.com for Google sign-in");
  process.exit(1);
}
if (!/form-action[^;]*https:\/\/accounts\.google\.com/.test(csp)) {
  console.error("FAIL: CSP form-action must allow https://accounts.google.com for Google sign-in");
  process.exit(1);
}

console.log("ok firebase-auth-proxy guard");

"use strict";

/**
 * A deterministic coding-agent session: one bug hunt, a follow-up, then a second task. Every
 * step appends an assistant tool call and its output, the way agents resend their history.
 * The outputs are the shapes agents read most: test runs, logs, search hits and source files.
 */

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const WORDS = "session token refresh cart order invoice price user account queue retry cache webhook email region batch worker".split(" ");
const pick = (r, list) => list[Math.floor(r() * list.length)];
const name = (r) => `${pick(r, WORDS)}${pick(r, WORDS).replace(/^./, (c) => c.toUpperCase())}`;

function testRun(r, failing) {
  const lines = ["> app@4.2.0 test", "> jest --runInBand", ""];
  const n = 120 + Math.floor(r() * 160);
  for (let i = 0; i < n; i++) lines.push(`PASS src/${pick(r, WORDS)}/${name(r)}.test.ts (${(r() * 9).toFixed(3)} s)`);
  if (failing) {
    lines.push(
      `FAIL src/${failing}.test.ts`,
      `  ● ${failing} › keeps the session alive while refreshing`,
      "",
      "    expect(received).toBe(expected) // Object.is equality",
      "",
      "    Expected: 45000",
      "    Received: 30000",
      "",
      `      at Object.<anonymous> (src/${failing}.test.ts:42:18)`,
      ""
    );
  }
  lines.push(`Tests:       ${failing ? "1 failed, " : ""}${n * 6} passed, ${n * 6 + (failing ? 1 : 0)} total`, `Time:        ${(20 + r() * 60).toFixed(2)} s`);
  return lines.join("\n");
}

function serverLog(r) {
  const lines = [];
  const n = 150 + Math.floor(r() * 200);
  for (let i = 0; i < n; i++) {
    const t = `2026-12-20T09:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`;
    if (i === Math.floor(n * 0.6)) lines.push(`${t} ERROR auth refresh failed: lock timeout after 30000ms user=u_8841 attempt=3`);
    else lines.push(`${t} INFO  ${pick(r, ["GET", "POST"])} /api/${pick(r, WORDS)}/${Math.floor(r() * 9000)} 200 ${Math.floor(r() * 400)}ms`);
  }
  return lines.join("\n");
}

function searchHits(r) {
  const n = 40 + Math.floor(r() * 80);
  return Array.from({ length: n }, () => `src/${pick(r, WORDS)}/${name(r)}.ts:${1 + Math.floor(r() * 400)}:  const ${name(r)} = await ${name(r)}(${pick(r, WORDS)}Id);`).join("\n");
}

function sourceFile(r) {
  const out = [`import { ${name(r)} } from "../lib/${pick(r, WORDS)}";`, ""];
  const n = 8 + Math.floor(r() * 14);
  for (let i = 0; i < n; i++) {
    const fn = name(r);
    out.push(
      `export async function ${fn}(${pick(r, WORDS)}Id: string, opts: Options = {}) {`,
      `  const ${pick(r, WORDS)} = await db.${pick(r, WORDS)}.findUnique({ where: { id: ${pick(r, WORDS)}Id } });`,
      `  if (!${pick(r, WORDS)}) throw new NotFoundError("${pick(r, WORDS)} ${i}");`,
      `  return ${name(r)}(${pick(r, WORDS)}, opts.${pick(r, WORDS)} ?? ${Math.floor(r() * 5000)});`,
      "}",
      ""
    );
  }
  return out.join("\n");
}

const SYSTEM = [
  "You are a coding agent working in a TypeScript repository. Read before you edit, keep changes small and run the tests.",
  ...Array.from({ length: 60 }, (_, i) => `Rule ${i + 1}: ${WORDS.slice(i % 9, (i % 9) + 7).join(" ")} must stay backwards compatible unless the user says otherwise.`),
].join("\n");

const TOOLS = ["bash", "read_file", "search", "edit_file"].map((n) => ({
  type: "function",
  function: { name: n, description: `Run ${n} in the workspace`, parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] } },
}));

const ASKS = [
  { ask: "The session test fails in CI. Find out why and fix it.", steps: 18 },
  { ask: "Good. Now make sure refresh retries are logged with the user id.", steps: 10 },
  { ask: "Run everything again and summarize what changed.", steps: 6 },
];

/** Yields each request body of the session, in order. */
function* sessionRequests({ model, seed = 7 } = {}) {
  const r = rng(seed);
  const kinds = [(i) => testRun(r, i % 2 ? null : "auth/session"), () => sourceFile(r), () => searchHits(r), () => sourceFile(r), () => serverLog(r)];
  const messages = [{ role: "system", content: SYSTEM }];
  let step = 0;
  for (const { ask, steps } of ASKS) {
    messages.push({ role: "user", content: ask });
    for (let i = 0; i < steps; i++) {
      yield { model, messages: structuredClone(messages), tools: TOOLS, max_tokens: 2000 };
      const id = `call_${step}`;
      messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: pick(r, ["bash", "read_file", "search"]), arguments: JSON.stringify({ input: name(r) }) } }] });
      messages.push({ role: "tool", tool_call_id: id, content: kinds[step % kinds.length](step) });
      step++;
    }
    yield { model, messages: structuredClone(messages), tools: TOOLS, max_tokens: 2000 };
    messages.push({ role: "assistant", content: `Done: ${name(r)} updated and the tests pass.` });
  }
}

module.exports = { sessionRequests };

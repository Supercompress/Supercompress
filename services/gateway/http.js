"use strict";

/**
 * Unadvertised HTTP edge helpers for the control-plane gateway.
 * Enable only when SC_CP_GATEWAY=1 (isGatewayEnabled).
 */

const { createWiredGateway } = require("./wire");
const { flags, createStoreFromEnv } = require("../../packages/control-plane");

function isGatewayEnabled() {
  return flags().gateway;
}

const HEARTBEAT_MS = 15_000;

function sseData(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function openaiStreamChunk({ id, model, created, content, delta, finish }) {
  return {
    id: id || "chatcmpl_stream",
    object: "chat.completion.chunk",
    created: created || Math.floor(Date.now() / 1000),
    model: model || "unknown",
    choices: [
      {
        index: 0,
        delta: delta || (finish ? {} : { content: content || "" }),
        finish_reason: finish || null,
      },
    ],
  };
}

/**
 * Write OpenAI-compatible SSE to a Node ServerResponse from ctx.stream.
 * Assumes pipeline already ran through stream stage (pass-through iterator ready).
 * First chunk carries delta.role; tool-call deltas pass through; the final chunk carries the
 * upstream finish_reason. A stream that fails mid-way ends with an error event, not "stop".
 */
async function writeOpenAiSse(res, ctx) {
  const id = ctx.openai?.id || `chatcmpl-${ctx.request_id || "x"}`;
  const model = ctx.model_routed || ctx.openai?.model || "unknown";
  const created = Math.floor((ctx.started_at_ms || Date.now()) / 1000);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (ctx.request_id) res.setHeader("x-sc-request-id", String(ctx.request_id));

  if (ctx.aborted) {
    res.statusCode = ctx.error?.status && ctx.error.status < 600 ? ctx.error.status : 502;
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.end(
      sseData({
        error: {
          message: ctx.error?.message || "aborted",
          type: "server_error",
        },
      })
    );
    return;
  }

  res.statusCode = 200;
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  const send = (obj) => {
    res.write(sseData(obj));
    if (typeof res.flush === "function") res.flush();
  };
  send(openaiStreamChunk({ id, model, created, delta: { role: "assistant", content: "" } }));

  // Fly closes a connection after 60s with no bytes, and reasoning models can think for longer
  // than that before the first token. SSE comments keep it open; clients ignore them.
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n");
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  const stream = ctx.stream;
  let sawToolCalls = false;
  // The client went away: stop reading so the upstream is released and the request is
  // finalized as cancelled (with the usage seen so far), not left open.
  const clientGone = () => Boolean(res.destroyed || res.writableEnded);
  try {
    if (stream && typeof stream[Symbol.asyncIterator] === "function") {
      for await (const raw of stream) {
        if (clientGone()) {
          ctx.client_closed = true;
          break;
        }
        if (!raw) continue;
        const piece = typeof raw === "string" ? { content: raw } : raw;
        const delta = {};
        if (piece.content) delta.content = piece.content;
        if (piece.tool_calls) {
          delta.tool_calls = piece.tool_calls;
          sawToolCalls = true;
        }
        if (delta.content || delta.tool_calls) send(openaiStreamChunk({ id, model, created, delta }));
      }
    } else {
      // No live stream: an idempotent replay carries the saved response instead.
      const saved = ctx.idempotent_replay ? ctx.openai?.choices?.[0]?.message : null;
      const output = saved || ctx.provider_result?.output;
      const text = typeof output === "string" ? output : output?.content || "";
      if (text) send(openaiStreamChunk({ id, model, created, content: text }));
      if (output?.tool_calls?.length) {
        sawToolCalls = true;
        const tool_calls = output.tool_calls.map((tc, index) => ({ index, ...tc }));
        send(openaiStreamChunk({ id, model, created, delta: { tool_calls } }));
      }
    }
  } catch (err) {
    send({
      error: {
        message: err?.code === "upstream_timeout" ? "upstream_timeout" : "upstream_stream_error",
        type: "server_error",
      },
    });
    if (!clientGone()) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
    return;
  } finally {
    clearInterval(heartbeat);
  }
  if (ctx.client_closed) return;
  const savedFinish = ctx.idempotent_replay ? ctx.openai?.choices?.[0]?.finish_reason : null;
  const finish = ctx.provider_result?.finish_reason || savedFinish || (sawToolCalls ? "tool_calls" : "stop");
  send(openaiStreamChunk({ id, model, created, finish }));
  // OpenAI clients that track usage ask for it with stream_options.include_usage: one last
  // chunk with empty choices and the token counts.
  if (ctx.normalized?.raw?.stream_options?.include_usage === true) {
    // Counts come from the provider, or from the saved response on an idempotent replay.
    // When neither reported usage, send null rather than claim a measured zero.
    const u = ctx.provider_result?.usage;
    const saved = ctx.idempotent_replay ? ctx.openai?.usage : null;
    let usage = null;
    if (u && ctx.provider_result?.usage_reported !== false && (u.input_tokens != null || u.output_tokens != null)) {
      const prompt = Number(u.input_tokens) || 0;
      const completion = Number(u.output_tokens) || 0;
      usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
    } else if (saved && (saved.prompt_tokens != null || saved.completion_tokens != null)) {
      const prompt = Number(saved.prompt_tokens) || 0;
      const completion = Number(saved.completion_tokens) || 0;
      usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
    }
    send({ id, object: "chat.completion.chunk", created, model, choices: [], usage });
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

/**
 * Singleton gateway for warm lambdas — rebuilt when options fingerprint changes.
 */
let _gw = null;
let _gwKey = "";

function getProcessGateway(options = {}) {
  const prod = process.env.NODE_ENV === "production";
  // No free money in production: wallets start at 0 unless an operator seeds them.
  const seedRaw = options.seedBalance ?? process.env.SC_CP_WALLET_SEED ?? (prod ? "0" : "100");
  const key = JSON.stringify({
    durableDir: options.durableDir || process.env.SC_CP_DURABLE_DIR || "",
    db: process.env.SC_CP_DATABASE_URL || process.env.DATABASE_URL || "",
    seed: String(seedRaw),
    defer: true,
  });
  if (_gw && _gwKey === key) return _gw;
  _gwKey = key;
  const store =
    options.store ||
    createStoreFromEnv({
      durableDir: options.durableDir,
      defaultBalance: Number(seedRaw) || 0,
      pool: options.pool,
    });
  _gw = createWiredGateway({
    deferStreamFinalize: true,
    ...options,
    store,
    seedBalance: Number(seedRaw) || 0,
  });
  return _gw;
}

module.exports = {
  isGatewayEnabled,
  sseData,
  openaiStreamChunk,
  writeOpenAiSse,
  getProcessGateway,
};

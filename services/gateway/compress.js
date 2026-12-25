"use strict";

/**
 * In-path compress for the gateway.
 * - Never compresses what the user wrote (the ask is only passed along for relevance).
 * - Emits Compression Trace sizes used by post-compress routing.
 * - A block compresses the same way on every turn, so the provider's prompt cache keeps
 *   matching. Cached input costs 2.5-25% of the input price: rewriting a cached message costs
 *   more than compressing it saves.
 */

const crypto = require("crypto");

const {
  traceFromCompressResult,
  estimateDollarsAvoided,
} = require("../../packages/control-plane");

function estimateTokens(text) {
  const s = String(text || "");
  if (!s) return 0;
  // ~4 chars/token heuristic — matches wire.js stub
  return Math.max(1, Math.ceil(s.length / 4));
}

/** Default scope: bulky blocks of at least this many characters (~500 tokens). */
const DEFAULT_MIN_CHARS = 2000;
/**
 * The local engine runs on the event loop that serves every stream on this machine, and its
 * time grows with input size. Past this many new characters per request, blocks go through as
 * is; the next turn picks them up, because blocks already compressed are remembered.
 */
const MAX_COMPRESS_CHARS = 400_000;

/** Text of a block: the whole string content, or one `{type:"text"}` part of an array content. */
function blockText(messages, b) {
  const m = messages[b.index];
  return b.part == null ? m.content : m.content[b.part].text;
}

/**
 * Which messages the gateway may compress, oldest first: tool results and earlier assistant
 * turns. Never a user message (it is a request, even when it is an old one) and never
 * system/developer instructions unless the policy opts in (compress_system: true), because
 * rewriting instructions changes model behaviour. Array contents (OpenAI content parts)
 * contribute each large text part as its own block; images and other parts are left alone.
 *
 * Each block carries the ask it is compressed against: the user message it was answering, not
 * the newest one, so its compressed text does not change when the conversation moves on.
 * `isNew` marks blocks after the last assistant turn, which no earlier request has sent.
 */
function eligibleBlocks(messages, opts = {}) {
  const minChars = opts.minChars ?? DEFAULT_MIN_CHARS;
  const firstUser = messages.find((m) => m.role === "user");
  const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
  let ask = askText(firstUser);
  const out = [];
  messages.forEach((m, index) => {
    const { role, content } = m;
    if (role === "user") {
      ask = askText(m);
      return;
    }
    const ok =
      role === "tool" ||
      (role === "assistant" && !m.tool_calls) ||
      (opts.includeSystem && (role === "system" || role === "developer"));
    if (!ok) return;
    // The previous request ended before the last assistant turn, so that turn is new as well.
    const isNew = index >= lastAssistant;
    if (typeof content === "string") {
      if (content.length >= minChars) out.push({ index, length: content.length, ask, isNew });
    } else if (Array.isArray(content)) {
      content.forEach((p, part) => {
        if (p?.type === "text" && typeof p.text === "string" && p.text.length >= minChars) {
          out.push({ index, part, length: p.text.length, ask, isNew });
        }
      });
    }
  });
  return out;
}

/** The text of a user message: what a block's relevance is judged against. */
function askText(m) {
  if (typeof m?.content === "string") return m.content;
  if (!Array.isArray(m?.content)) return "";
  return m.content.filter((p) => p?.type === "text").map((p) => String(p.text || "")).join("\n");
}

/** Compressed blocks by content, so a resent history costs no engine time. Bounded by size. */
function createBlockMemo(maxChars = 32_000_000) {
  const map = new Map();
  let chars = 0;
  const size = (v) => (v.compressed_text || "").length + 200;
  return {
    get(key) {
      const v = map.get(key);
      if (v === undefined) return undefined;
      map.delete(key);
      map.set(key, v);
      return v;
    },
    set(key, v) {
      if (map.has(key)) return;
      map.set(key, v);
      chars += size(v);
      for (const [oldest, old] of map) {
        if (chars <= maxChars) break;
        map.delete(oldest);
        chars -= size(old);
      }
    },
    get size() {
      return map.size;
    },
  };
}

/**
 * @param {{
 *   neuralKeep?: (context: string, query: string) => Promise<object|null>,
 *   localCompress?: (context: string, query: string) => Promise<object>|object,
 *   preferNeural?: boolean,
 *   minChars?: number,
 * }} [options]
 */
// Engine passthrough reasons are fixed identifiers; keep only that shape in traces.
function safeReason(reason) {
  const text = String(reason || "compressor_unavailable");
  return /^[a-z0-9_+.-]{1,64}$/i.test(text) ? text : "no_savings";
}

function createCompressFn(options = {}) {
  const preferNeural = options.preferNeural !== false;

  async function compressText(context, ask) {
    if (preferNeural && typeof options.neuralKeep === "function") {
      try {
        const remote = await options.neuralKeep(context, ask);
        if (remote && remote.compressed_text != null) {
          const original = remote.original_tokens || estimateTokens(context);
          const kept = remote.kept_tokens || estimateTokens(remote.compressed_text);
          return {
            compressed_text: remote.compressed_text,
            original_tokens: original,
            kept_tokens: kept,
            engine: "neural_keep",
            strategy: "neural_keep",
          };
        }
      } catch (_) {
        /* fall through to the local compiler */
      }
    }
    if (typeof options.localCompress === "function") {
      try {
        const local = await options.localCompress(context, ask);
        if (local && local.compressed_text != null) {
          return {
            compressed_text: local.compressed_text,
            original_tokens: local.original_tokens || estimateTokens(context),
            kept_tokens:
              local.kept_tokens ?? local.compressed_tokens ?? estimateTokens(local.compressed_text),
            engine: local.mode === "fast" ? "fast" : "compiler",
            strategy: local.mode === "neural-keep" ? "neural_keep" : local.mode === "fast" ? "fast" : "compiler",
            passthrough_reason: local.compression_safety?.status === "passthrough"
              ? local.compression_safety.reason || local.selection_reason || "no_savings"
              : null,
          };
        }
      } catch (_) {
        /* fall through */
      }
    }
    return null;
  }

  const memo = createBlockMemo();

  return async function compressCtx(ctx) {
    const messages = Array.isArray(ctx.normalized?.messages) ? ctx.normalized.messages : [];
    const blocks = eligibleBlocks(messages, {
      minChars: ctx.compress_opts?.min_chars ?? options.minChars,
      includeSystem: ctx.compress_opts?.include_system === true,
    });

    if (!blocks.length) {
      ctx.compress_result = { original_tokens: 0, kept_tokens: 0, tokens_saved: 0, strategy: "skip" };
      ctx.compression = traceFromCompressResult({
        original_tokens: 0,
        kept_tokens: 0,
        strategy: "skip",
        skip_reason: "nothing_to_compress",
      });
      return ctx;
    }

    const next = messages.map((m) => ({
      ...m,
      ...(Array.isArray(m.content) ? { content: m.content.map((part) => ({ ...part })) } : {}),
    }));
    let original = 0;
    let kept = 0;
    let savedNew = 0;
    let budget = MAX_COMPRESS_CHARS;
    const strategies = new Set();
    const passReasons = [];
    for (const b of blocks) {
      const text = blockText(next, b);
      const key = crypto
        .createHash("sha256")
        .update(JSON.stringify([ctx.auth?.org_id || null, b.ask, text]))
        .digest("base64");
      let r = memo.get(key);
      if (r === undefined) {
        if (text.length > budget) {
          r = { passthrough_reason: "compress_budget" };
        } else {
          budget -= text.length;
          r = await compressText(text, b.ask);
          // A compressor that was unavailable may answer next time; anything else is final.
          if (r) memo.set(key, r.compressed_text === text ? { ...r, compressed_text: null } : r);
        }
      }
      // Count both sides the way the rest of the gateway counts prompts: engines have their own
      // tokenizers, and mixing units overstates what was saved.
      const before = estimateTokens(text);
      const after = r?.compressed_text ? estimateTokens(r.compressed_text) : before;
      if (after < before) {
        if (b.part == null) next[b.index].content = r.compressed_text;
        else next[b.index].content[b.part].text = r.compressed_text;
        original += before;
        kept += after;
        if (b.isNew) savedNew += before - after;
        strategies.add(r.strategy);
      } else {
        original += before;
        kept += before;
        passReasons.push(r ? r.passthrough_reason || "no_savings" : "compressor_unavailable");
      }
    }
    const strategy = strategies.has("neural_keep")
      ? "neural_keep"
      : strategies.has("fast")
        ? "fast"
        : strategies.size
          ? "compiler"
          : "skip";

    // Never put the ask into compress_result fields that leak into traces.
    ctx.compress_result = {
      original_tokens: original,
      kept_tokens: kept,
      tokens_saved: Math.max(0, original - kept),
      // Part of tokens_saved that no earlier request in this conversation already saved.
      tokens_saved_new: savedNew,
      engine: strategy === "skip" ? "compiler" : strategy,
      strategy,
      blocks: blocks.length,
    };
    ctx.compression = traceFromCompressResult(ctx.compress_result, {
      strategy,
      ...(strategy === "skip" ? { skip_reason: safeReason(passReasons[0]) } : {}),
      dollars_avoided_est: estimateDollarsAvoided(original, kept),
    });
    if (ctx.normalized) ctx.normalized = { ...ctx.normalized, messages: next };
    return ctx;
  };
}

/**
 * Default factory for the gateway: Neural Keep with a short budget (no warm-up wait, one
 * attempt) so a busy worker never stalls the model call, then the local compiler.
 */
function createDefaultCompressFn(options = {}) {
  // The Fast extractive engine is the default, as on /v1/compress. SC_COMPRESS_ENGINE=legacy
  // restores Neural Keep first, then the compiler.
  if (options.neuralKeep === undefined && options.localCompress === undefined) {
    let engine = null;
    try {
      engine = require("../../api/_lib/engine");
    } catch {
      engine = null;
    }
    if (engine && typeof engine.fastEngineEnabled === "function" && engine.fastEngineEnabled()) {
      return createCompressFn({
        ...options,
        preferNeural: false,
        localCompress: (context, query) => engine.compressFast(context, query),
      });
    }
  }
  let neuralKeep = options.neuralKeep;
  if (neuralKeep === undefined) {
    try {
      const nk = require("../../api/_lib/neural-keep");
      const budgetMs = Number(process.env.SC_CP_NK_BUDGET_MS) || 1500;
      neuralKeep = (context, query) =>
        nk.compressViaNeuralKeep(context, query, {
          budgetMs,
          waitReady: false,
          maxAttempts: 1,
          minRemainingMs: 0,
        });
    } catch {
      neuralKeep = null;
    }
  }
  let localCompress = options.localCompress;
  if (localCompress === undefined) {
    try {
      const engine = require("../../api/_lib/engine");
      localCompress = (context, query) => engine.compress(context, query);
    } catch {
      localCompress = null;
    }
  }
  return createCompressFn({
    ...options,
    neuralKeep: neuralKeep || undefined,
    localCompress: localCompress || undefined,
  });
}

module.exports = {
  askText,
  eligibleBlocks,
  DEFAULT_MIN_CHARS,
  createCompressFn,
  createDefaultCompressFn,
  estimateTokens,
};

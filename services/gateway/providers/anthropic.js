"use strict";

const { iterateSseData } = require("./sse");
const { fetchUpstream, abortError, inBandError, upstreamHttpError, truncatedStreamError } = require("./upstream");

const DEFAULT_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";

/** Models that still accept sampling parameters: Claude 3.x and the 4.0-4.6 families. */
function acceptsSampling(model) {
  return /^claude-(?:3|(?:opus|sonnet|haiku)-(?:3|4(?:-[0-6])?(?:$|@|-\d{8})))/i.test(String(model || ""));
}
const NO_FORCED_TOOL = /^claude-(?:fable-5-[12]|mythos-5-[12]|opus-5-5|sonnet-5-5)/i;

const STOP_REASON = {
  end_turn: "stop",
  stop_sequence: "stop",
  pause_turn: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
};

function mapStopReason(reason) {
  if (!reason) return null;
  return STOP_REASON[reason] || "stop";
}

const EPHEMERAL = { type: "ephemeral" };

/** A caller's own cache breakpoint, the shape OpenRouter and Anthropic clients send. */
function cacheMark(part) {
  const mark = part?.cache_control;
  if (mark?.type !== "ephemeral") return {};
  // The 1-hour cache is written at 2x input, a rate the catalog does not carry: use 5 minutes.
  return { cache_control: EPHEMERAL };
}

/**
 * Prompt caching is opt-in on Anthropic. A follow-up request resends everything before it, so
 * cache the whole prompt then; the first request of an agent (it has tools) caches only the
 * instructions other sessions share. A one-off prompt is never read again and a cache write
 * costs 1.25x, so it gets no breakpoint. Breakpoints the caller set are used as they are.
 */
function addCaching(body, { callerMarks }) {
  if (callerMarks > 0) return;
  const followUp = body.messages.some((m) => m.role === "assistant");
  if (!followUp && !body.tools) return;
  if (body.system) body.system = [{ type: "text", text: body.system, cache_control: EPHEMERAL }];
  if (followUp) body.cache_control = EPHEMERAL;
}

/** OpenAI content (string or parts) → Anthropic content blocks. */
function toAnthropicBlocks(content) {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [{ type: "text", text: JSON.stringify(content) }];
  const blocks = [];
  for (const part of content) {
    if (!part) continue;
    if (part.type === "text") {
      // Anthropic rejects empty text blocks; OpenAI accepts them.
      if (part.text) blocks.push({ type: "text", text: String(part.text), ...cacheMark(part) });
    }
    else if (part.type === "image_url") {
      const url = String(part.image_url?.url || part.image_url || "");
      const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
      blocks.push(
        m
          ? { type: "image", source: { type: "base64", media_type: m[1], data: m[2] }, ...cacheMark(part) }
          : { type: "image", source: { type: "url", url }, ...cacheMark(part) }
      );
    } else blocks.push({ type: "text", text: JSON.stringify(part) });
  }
  return blocks;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && p.type === "text" ? String(p.text || "") : ""))
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

function parseArgs(raw) {
  if (raw && typeof raw === "object") return raw;
  try {
    const v = JSON.parse(String(raw || "{}"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * Map OpenAI-shaped NormalizedRequest messages → Anthropic Messages API body.
 * system/developer → system; assistant tool_calls → tool_use blocks; tool messages →
 * tool_result blocks on a user turn. Consecutive same-role turns are merged.
 */
function buildAnthropicBody(ctx, upstreamModel) {
  const n = ctx.normalized || {};
  const systemParts = [];
  const messages = [];
  const marked = (content) => (Array.isArray(content) ? content.filter((p) => cacheMark(p).cache_control).length : 0);
  let callerMarks = 0;
  const systemBlocks = []; // the same text, split where the caller put cache breakpoints
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };
  for (const m of n.messages || []) {
    const role = String(m.role || "user");
    if (role === "system" || role === "developer") {
      const t = textOf(m.content);
      if (t) systemParts.push(t);
      if (t) systemBlocks.push(...(marked(m.content) ? toAnthropicBlocks(m.content) : [{ type: "text", text: t }]));
      continue;
    }
    if (role === "tool") {
      // The result is sent as one block, so only a mark on its last part keeps its place.
      const mark = Array.isArray(m.content) ? cacheMark(m.content[m.content.length - 1]) : {};
      if (mark.cache_control) callerMarks++;
      push("user", [
        {
          type: "tool_result",
          tool_use_id: String(m.tool_call_id || ""),
          // Keep images in tool results (screenshots); text-only results stay a plain string.
          content:
            Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url")
              ? toAnthropicBlocks(m.content).map(({ cache_control: _mark, ...block }) => block)
              : textOf(m.content),
          ...mark,
        },
      ]);
      continue;
    }
    callerMarks += marked(m.content);
    if (role === "assistant") {
      const blocks = toAnthropicBlocks(m.content);
      for (const tc of m.tool_calls || []) {
        blocks.push({
          type: "tool_use",
          id: String(tc.id || ""),
          name: String(tc.function?.name || ""),
          input: parseArgs(tc.function?.arguments),
        });
      }
      push("assistant", blocks);
      continue;
    }
    push("user", toAnthropicBlocks(m.content));
  }
  // Anthropic needs at least one non-empty user turn; OpenAI accepts a system-only request.
  // Send the system text as the user turn rather than an empty block (which is a 400).
  if (!messages.length) {
    const text = systemParts.join("\n\n");
    systemParts.length = 0;
    messages.push({ role: "user", content: [{ type: "text", text: text || "." }] });
  }

  const body = {
    model: upstreamModel || ctx.model_routed || n.model,
    messages,
    max_tokens: n.max_tokens != null ? Number(n.max_tokens) : 4096,
    stream: n.stream === true,
  };
  const systemMarks = systemParts.length ? marked(systemBlocks) : 0;
  if (systemParts.length) body.system = systemMarks ? systemBlocks : systemParts.join("\n\n");
  const p = n.params || {};
  // Claude 4.7 and later reject temperature/top_p/top_k (400), so they are dropped there.
  // Older models take temperature 0-1 (OpenAI allows 0-2).
  if (acceptsSampling(body.model)) {
    if (n.temperature != null) body.temperature = Math.min(1, Math.max(0, Number(n.temperature) || 0));
    if (p.top_p != null && n.temperature == null) body.top_p = p.top_p;
  }
  if (p.stop != null) body.stop_sequences = Array.isArray(p.stop) ? p.stop : [p.stop];
  if (p.user) body.metadata = { user_id: String(p.user).slice(0, 256) };
  if (Array.isArray(n.tools) && n.tools.length) {
    body.tools = n.tools.map((t) => ({
      name: t.function?.name || t.name,
      description: t.function?.description || t.description || "",
      input_schema: t.function?.parameters || t.input_schema || { type: "object", properties: {} },
    }));
    const tc = p.tool_choice;
    // Fable 5.1, Mythos 5.1, Opus 5.5 and Sonnet 5.5 reject forced tool use (400); they get
    // "auto" and pick the tool from the request instead.
    const forcedOk = !NO_FORCED_TOOL.test(String(body.model || ""));
    if (tc === "required") body.tool_choice = { type: forcedOk ? "any" : "auto" };
    else if (tc === "none") body.tool_choice = { type: "none" };
    else if (tc && typeof tc === "object" && tc.function?.name) {
      body.tool_choice = forcedOk ? { type: "tool", name: tc.function.name } : { type: "auto" };
    }
    if (p.parallel_tool_calls === false && body.tool_choice) {
      body.tool_choice.disable_parallel_tool_use = true;
    } else if (p.parallel_tool_calls === false) {
      body.tool_choice = { type: "auto", disable_parallel_tool_use: true };
    }
  }
  addCaching(body, { callerMarks: callerMarks + systemMarks });
  return body;
}

function extractTextBlocks(json) {
  const blocks = Array.isArray(json?.content) ? json.content : [];
  return blocks
    .filter((b) => b && b.type === "text")
    .map((b) => b.text || "")
    .join("");
}

function extractToolCalls(json) {
  const blocks = Array.isArray(json?.content) ? json.content : [];
  return blocks
    .filter((b) => b && b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }));
}

/** Anthropic usage → normalized; cache reads and writes count as prompt tokens. */
function mapUsage(u = {}) {
  const cacheRead = Number(u.cache_read_input_tokens) || 0;
  const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
  return {
    input_tokens: (Number(u.input_tokens) || 0) + cacheRead + cacheWrite,
    output_tokens: Number(u.output_tokens) || 0,
    ...(cacheRead ? { cached_input_tokens: cacheRead } : {}),
    ...(cacheWrite ? { cache_write_tokens: cacheWrite } : {}),
  };
}

/**
 * @param {object} options
 * @param {string} [options.apiKey]
 * @param {string} [options.baseUrl]
 * @param {typeof fetch} [options.fetchImpl]
 */
function createAnthropicProvider(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const baseUrl = options.baseUrl || DEFAULT_URL;

  async function callAnthropic(ctx, call = {}) {
    const apiKey = options.apiKey || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      const err = new Error("anthropic_api_key_missing");
      err.status = 401;
      err.code = "anthropic_api_key_missing";
      throw err;
    }
    if (typeof fetchImpl !== "function") {
      const err = new Error("fetch_unavailable");
      err.status = 500;
      throw err;
    }

    const body = buildAnthropicBody(ctx, call.model);
    const { res, done, isTimedOut } = await fetchUpstream(
      fetchImpl,
      baseUrl,
      {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
          "Content-Type": "application/json",
          Accept: body.stream ? "text/event-stream" : "application/json",
        },
        body: JSON.stringify(body),
      },
      ctx,
      { timeoutMs: options.timeoutMs }
    );

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      done();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* keep */
      }
      throw upstreamHttpError("anthropic", res.status, parsed);
    }

    if (body.stream) {
      const acc = { content: "", usage: { input_tokens: 0, output_tokens: 0 } };
      const toolCalls = [];
      const blockToTool = new Map();
      let rawUsage = {};

      async function* streamDeltas() {
        let ended = false;
        try {
          for await (const data of iterateSseData(res)) {
            if (!data) continue;
            let json;
            try {
              json = JSON.parse(data);
            } catch {
              continue;
            }
            const type = json.type;
            if (type === "error") throw inBandError("anthropic", json);
            if (type === "message_start" && json.message?.usage) {
              rawUsage = { ...json.message.usage };
            } else if (type === "content_block_start" && json.content_block?.type === "tool_use") {
              const idx = toolCalls.length;
              blockToTool.set(json.index, idx);
              const tc = {
                id: json.content_block.id,
                type: "function",
                function: { name: json.content_block.name, arguments: "" },
              };
              toolCalls.push(tc);
              yield {
                tool_calls: [
                  { index: idx, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } },
                ],
              };
            } else if (type === "content_block_delta" && json.delta?.type === "text_delta") {
              const piece = String(json.delta.text || "");
              if (piece) {
                acc.content += piece;
                yield { content: piece };
              }
            } else if (type === "content_block_delta" && json.delta?.type === "input_json_delta") {
              const idx = blockToTool.get(json.index);
              const frag = String(json.delta.partial_json || "");
              if (idx != null && frag) {
                toolCalls[idx].function.arguments += frag;
                yield { tool_calls: [{ index: idx, function: { arguments: frag } }] };
              }
            } else if (type === "message_delta") {
              // Counts it does not repeat arrive as null: keep the ones from message_start.
              for (const [k, v] of Object.entries(json.usage || {})) if (v != null) rawUsage[k] = v;
              if (json.delta?.stop_reason) {
                ended = true;
                ctx.provider_result.finish_reason = mapStopReason(json.delta.stop_reason);
              }
            } else if (type === "message_stop") {
              ended = true;
            }
          }
          if (!ended) throw truncatedStreamError("anthropic");
        } catch (err) {
          throw abortError(err, isTimedOut(), ctx.abort_signal);
        } finally {
          done();
          // Keep the usage seen so far (message_start carries input tokens) even when the
          // stream ends early — a client disconnect still needs a usage row.
          ctx.provider_result.usage = mapUsage(rawUsage);
        }
        acc.usage = mapUsage(rawUsage);
        ctx.provider_result.output = {
          content: acc.content,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        };
        ctx.provider_result.usage = acc.usage;
      }

      ctx.provider_result = {
        model: body.model,
        provider: "anthropic",
        output: { content: "" },
        usage: acc.usage,
        finish_reason: null,
        stream: streamDeltas(),
      };
      return ctx;
    }

    let json;
    try {
      json = await res.json();
    } catch (err) {
      throw abortError(err, isTimedOut(), ctx.abort_signal);
    } finally {
      done();
    }
    if (json.type === "error") throw inBandError("anthropic", json);
    const toolCalls = extractToolCalls(json);
    ctx.provider_result = {
      model: json.model || body.model,
      provider: "anthropic",
      output: {
        content: extractTextBlocks(json),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: mapStopReason(json.stop_reason),
      usage: mapUsage(json.usage),
      raw: json,
    };
    return ctx;
  }

  return callAnthropic;
}

module.exports = {
  createAnthropicProvider,
  buildAnthropicBody,
  extractTextBlocks,
  extractToolCalls,
  mapStopReason,
  mapUsage,
};

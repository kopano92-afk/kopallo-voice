import type {
  ContentBlockParam,
  Message,
  MessageCreateParamsNonStreaming,
  MessageParam,
} from "@anthropic-ai/sdk/resources/messages";

/**
 * Groq, Cerebras and OpenRouter speak OpenAI's Chat Completions format. The tutor keeps
 * its conversation in Claude's Messages format (so stored calls stay the same
 * whichever AI answered), and this file converts each request out and each
 * streamed reply back.
 */

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface CompatProvider {
  name: "groq" | "cerebras" | "openrouter";
  /** The Chat Completions endpoint. */
  url: string;
  apiKey: string;
  /** Groq uses max_completion_tokens; OpenRouter uses max_tokens. */
  maxTokensField: "max_tokens" | "max_completion_tokens";
  /** Provider-specific request fields for a model. */
  extra(model: string): Record<string, unknown>;
}

export function groqProvider(apiKey: string): CompatProvider {
  return {
    name: "groq",
    url: "https://api.groq.com/openai/v1/chat/completions",
    apiKey,
    maxTokensField: "max_completion_tokens",
    extra(model) {
      // Reasoning adds silence before the first word on a phone call, so keep
      // it low or off. With tools or JSON mode Groq refuses raw reasoning, and
      // GPT-OSS takes include_reasoning instead of reasoning_format.
      if (model.startsWith("openai/gpt-oss")) return { reasoning_effort: "low", include_reasoning: false };
      if (model.startsWith("qwen/")) return { reasoning_effort: "none", reasoning_format: "hidden" };
      return {};
    },
  };
}

/**
 * Cerebras (api.cerebras.ai), OpenAI-compatible. Its terms (checked 16
 * December 2026) let an app serve end users of any age, need the account
 * holder to be 13 or older, and don't let Cerebras train on what is sent.
 * It counts max_completion_tokens against the per-minute limit before a
 * request runs, so that is always sent (small).
 */
export function cerebrasProvider(apiKey: string): CompatProvider {
  return {
    name: "cerebras",
    url: "https://api.cerebras.ai/v1/chat/completions",
    apiKey,
    maxTokensField: "max_completion_tokens",
    extra(model) {
      // No long reasoning before the first spoken word.
      if (model.startsWith("qwen")) return { reasoning_effort: "none" };
      if (model.startsWith("gpt-oss")) return { reasoning_effort: "low" };
      return {};
    },
  };
}

export function openRouterProvider(apiKey: string, allowTraining: boolean): CompatProvider {
  return {
    name: "openrouter",
    url: "https://openrouter.ai/api/v1/chat/completions",
    apiKey,
    maxTokensField: "max_tokens",
    extra() {
      return {
        provider: {
          // "deny" keeps requests away from providers that store or train on
          // what learners say. Fewer free models qualify, so some requests
          // fall through to the next route.
          data_collection: allowTraining ? "allow" : "deny",
          // Only models that support tools (or JSON, or images) get the request.
          require_parameters: true,
        },
      };
    },
  };
}

export type RouteErrorKind = "rate" | "too-large" | "auth" | "server" | "timeout" | "bad-request" | "no-model" | "broken" | "refused";

/** A route that failed. `spoke` is true once any words reached the caller, after which no other route may take over. */
export class RouteError extends Error {
  constructor(
    readonly kind: RouteErrorKind,
    readonly status: number | null,
    readonly retryAfterSec: number | null,
    public spoke = false,
    /** On a 429, which limit ran out when the headers say: "requests" (Groq's is per day) or "tokens" (per minute). */
    readonly limit: "requests" | "tokens" | null = null,
  ) {
    super(`AI route failed: ${kind}${status ? ` (${status})` : ""}`);
    this.name = "RouteError";
  }
}

export function kindForStatus(status: number): RouteErrorKind {
  if (status === 429) return "rate";
  if (status === 413) return "too-large";
  if (status === 401 || status === 402 || status === 403) return "auth";
  if (status === 404) return "no-model";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "server";
  return "bad-request";
}

/** Reads a duration like "7.66s", "2m59.56s" or "450ms" (Groq's x-ratelimit-reset-* headers) as seconds. */
export function parseResetDuration(v: string | null): number | null {
  if (!v) return null;
  const m = /^\s*(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?\s*$/.exec(v);
  if (!m || !(m[1] || m[2] || m[3] || m[4])) return null;
  const secs = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 1000;
  return Number.isFinite(secs) ? secs : null;
}

/** Which limit a 429 hit, from Groq-style x-ratelimit headers; null when they aren't sent. */
export function limitHit(res: Response): "requests" | "tokens" | null {
  const req = res.headers.get("x-ratelimit-remaining-requests");
  const tok = res.headers.get("x-ratelimit-remaining-tokens");
  if (req !== null && req.trim() === "0") return "requests";
  if (tok !== null) return "tokens";
  return null;
}

/**
 * Seconds to wait after a 429. Groq sends retry-after; when it doesn't, the
 * time until the per-minute token or request count resets says the same.
 */
export function retryAfter(res: Response): number | null {
  const v = res.headers.get("retry-after");
  const n = v === null ? NaN : Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.min(Math.ceil(n), 3600);
  // Out of requests for now: wait for those to come back. Otherwise it was the per-minute token count.
  const outOfRequests = res.headers.get("x-ratelimit-remaining-requests")?.trim() === "0";
  const reset = parseResetDuration(res.headers.get(outOfRequests ? "x-ratelimit-reset-requests" : "x-ratelimit-reset-tokens"));
  return reset === null ? null : Math.min(Math.ceil(reset), 3600);
}

// ---------------------------------------------------------------- request

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
type ChatContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

const TRIM_NOTE = "(Kopallo note: some earlier turns of this call are left out here to save space.)";

function blocks(content: MessageParam["content"]): ContentBlockParam[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

function hasToolResult(m: MessageParam): boolean {
  return typeof m.content !== "string" && m.content.some((b) => b.type === "tool_result");
}

const MAX_EARLIER = 800;

/** The learner's own lines in the messages left out, so names and dates they gave stay known. */
function earlierLearnerWords(dropped: MessageParam[]): string {
  const lines: string[] = [];
  for (const m of dropped) {
    if (m.role !== "user" || hasToolResult(m)) continue;
    for (const b of blocks(m.content)) {
      if (b.type !== "text") continue;
      // Kopallo's own notes in a message are left out; only what the learner said is kept.
      const said = b.text
        .split("\n")
        .filter((l) => l.trim() && !l.trimStart().startsWith("(Kopallo note"))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (said) lines.push(said);
    }
  }
  const all = lines.join(" / ");
  if (all.length <= MAX_EARLIER) return all;
  const half = MAX_EARLIER / 2;
  return `${all.slice(0, half)} ... ${all.slice(-half)}`;
}

/**
 * Free tiers count tokens per minute, so long calls send only the first
 * message (it holds the Kopallo notes for the call) and the most recent
 * `limit` messages, cut where the learner spoke so no tool result is orphaned.
 * What the learner said in the left-out part goes in a short note, so the
 * tutor can still answer "what's my name?" or "when is my test?".
 */
export function trimHistory(messages: MessageParam[], limit: number): MessageParam[] {
  if (messages.length <= limit + 1 || limit < 2) return messages;
  let start = -1;
  for (let i = messages.length - limit; i < messages.length; i++) {
    if (i > 0 && messages[i].role === "user" && !hasToolResult(messages[i])) {
      start = i;
      break;
    }
  }
  if (start <= 1) return messages;
  const tail = messages.slice(start);
  const earlier = earlierLearnerWords(messages.slice(1, start));
  const note = earlier
    ? `${TRIM_NOTE.slice(0, -1)} In those turns the learner said: "${earlier}")`
    : TRIM_NOTE;
  const first = { role: "user", content: [{ type: "text" as const, text: note }, ...blocks(tail[0].content)] } as MessageParam;
  return [messages[0], first, ...tail.slice(1)];
}

/** Tool call IDs that every provider, Claude included, accepts. */
export function safeToolId(id: unknown, n: number): string {
  const clean = typeof id === "string" ? id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) : "";
  return clean || `call_${n}_${Math.random().toString(36).slice(2, 10)}`;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}

/** Converts Claude-format messages to Chat Completions messages. Thinking blocks are dropped. */
export function toChatMessages(system: string, messages: MessageParam[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    const bs = blocks(m.content);
    if (m.role === "system") {
      const text = bs.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
      if (text) out.push({ role: "system", content: text });
      continue;
    }
    if (m.role === "assistant") {
      const text = bs.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const calls: ChatToolCall[] = bs.flatMap((b) =>
        b.type === "tool_use"
          ? [{ id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }]
          : [],
      );
      if (!text && calls.length === 0) continue;
      out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // Tool results come straight after the assistant turn that asked for them.
    for (const b of bs) {
      if (b.type === "tool_result") {
        const text = toolResultText(b.content);
        out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.is_error ? `ERROR: ${text}` : text });
      }
    }
    const parts: ChatContentPart[] = [];
    for (const b of bs) {
      if (b.type === "text" && b.text) parts.push({ type: "text", text: b.text });
      if (b.type === "image" && b.source.type === "base64") {
        parts.push({ type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
      }
    }
    if (parts.length === 0) continue;
    const textOnly = parts.every((p) => p.type === "text");
    out.push({ role: "user", content: textOnly ? parts.map((p) => (p as { text: string }).text).join("\n") : parts });
  }
  return out;
}

function systemText(system: MessageCreateParamsNonStreaming["system"]): string {
  if (!system) return "";
  return typeof system === "string" ? system : system.map((b) => b.text).join("\n\n");
}

/** One Chat Completions request built from the tutor's Claude request. */
export function toChatRequest(
  provider: CompatProvider,
  model: string,
  params: MessageCreateParamsNonStreaming,
  historyLimit: number,
): Record<string, unknown> {
  const tools = (params.tools ?? []).flatMap((t) =>
    "input_schema" in t
      ? [{ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } }]
      : [],
  );
  const choice = params.tool_choice?.type === "none" ? "none" : "auto";
  return {
    model,
    messages: toChatMessages(systemText(params.system), trimHistory(params.messages, historyLimit)),
    ...(tools.length ? { tools, tool_choice: choice } : {}),
    [provider.maxTokensField]: params.max_tokens,
    stream: true,
    ...provider.extra(model),
  };
}

// ---------------------------------------------------------------- response

/**
 * Some open models write their reasoning inside <think> tags in the answer.
 * This keeps those parts from being spoken, even when a tag is split across
 * streamed pieces.
 */
export class ThinkFilter {
  private buf = "";
  private inside = false;

  push(delta: string): string {
    this.buf += delta;
    let out = "";
    for (;;) {
      const tag = this.inside ? "</think>" : "<think>";
      const i = this.buf.indexOf(tag);
      if (i >= 0) {
        if (!this.inside) out += this.buf.slice(0, i);
        this.buf = this.buf.slice(i + tag.length);
        this.inside = !this.inside;
        continue;
      }
      // Hold back a tail that could be the start of a tag.
      let keep = 0;
      for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--) {
        if (tag.startsWith(this.buf.slice(-k))) {
          keep = k;
          break;
        }
      }
      if (!this.inside) out += this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      return out;
    }
  }

  flush(): string {
    const rest = this.inside ? "" : this.buf;
    this.buf = "";
    return rest;
  }
}

export interface ChatResult {
  text: string;
  toolCalls: { id: unknown; name: string; arguments: string }[];
  finishReason: string | null;
  model: string;
}

/** Turns a finished Chat Completions reply into a Claude-format message. */
export function toClaudeMessage(r: ChatResult): Message {
  const content: unknown[] = [];
  if (r.text) content.push({ type: "text", text: r.text, citations: null });
  r.toolCalls.forEach((c, n) => {
    let input: unknown = {};
    try {
      input = c.arguments ? JSON.parse(c.arguments) : {};
    } catch {
      input = {};
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) input = {};
    content.push({ type: "tool_use", id: safeToolId(c.id, n), name: c.name, input });
  });
  const hasTools = r.toolCalls.length > 0;
  const stop =
    r.finishReason === "length"
      ? "max_tokens"
      : r.finishReason === "content_filter"
        ? "refusal"
        : hasTools
          ? "tool_use"
          : "end_turn";
  return {
    id: `msg_compat_${Date.now().toString(36)}`,
    type: "message",
    role: "assistant",
    model: r.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  } as unknown as Message;
}

interface ChunkChoice {
  delta?: {
    content?: string | null;
    tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
  };
  finish_reason?: string | null;
}

function errorFromBody(e: unknown): RouteError {
  const code = e && typeof e === "object" ? Number((e as { code?: unknown }).code) : NaN;
  return new RouteError(Number.isFinite(code) ? kindForStatus(code) : "broken", Number.isFinite(code) ? code : null, null);
}

async function send(provider: CompatProvider, body: Record<string, unknown>, signal: AbortSignal, fetchFn: FetchFn): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(provider.url, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new RouteError("timeout", null, null);
  }
  if (!res.ok) {
    // The body can echo the request, so it is never read into logs.
    await res.body?.cancel().catch(() => undefined);
    throw new RouteError(kindForStatus(res.status), res.status, retryAfter(res), false, res.status === 429 ? limitHit(res) : null);
  }
  return res;
}

/** Links an outer abort signal to a fresh controller with its own timers. */
function linked(outer: AbortSignal): AbortController {
  const c = new AbortController();
  if (outer.aborted) c.abort();
  else outer.addEventListener("abort", () => c.abort(), { once: true });
  return c;
}

/**
 * Streams one reply. Words go to `onText` as they arrive (with <think> parts
 * removed). If no data arrives within `firstByteMs` the request is dropped as
 * a timeout, so the next route can answer while the caller is still waiting.
 */
export async function streamChat(
  provider: CompatProvider,
  body: Record<string, unknown>,
  onText: (delta: string) => void,
  signal: AbortSignal,
  opts: { firstByteMs: number; totalMs: number; fetchFn: FetchFn },
): Promise<ChatResult> {
  const ctl = linked(signal);
  let timedOut = false;
  const timeout = () => {
    timedOut = true;
    ctl.abort();
  };
  let firstTimer: ReturnType<typeof setTimeout> | null = setTimeout(timeout, opts.firstByteMs);
  const totalTimer = setTimeout(timeout, opts.totalMs);
  const filter = new ThinkFilter();
  const calls: { id: unknown; name: string; arguments: string }[] = [];
  let text = "";
  let spoke = false;
  let finishReason: string | null = null;
  let model = String(body.model);
  const emit = (s: string) => {
    if (!s) return;
    text += s;
    spoke = true;
    onText(s);
  };

  try {
    const res = await send(provider, body, ctl.signal, opts.fetchFn);
    if (!res.body) throw new RouteError("broken", null, null);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let done = false;
    while (!done) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      if (firstTimer) {
        clearTimeout(firstTimer);
        firstTimer = null;
      }
      pending += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // blank lines and ": comments"
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
          done = true;
          break;
        }
        let chunk: { model?: unknown; error?: unknown; choices?: ChunkChoice[] };
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (typeof chunk.model === "string") model = chunk.model;
        if (chunk.error) throw errorFromBody(chunk.error);
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (typeof choice.delta?.content === "string") emit(filter.push(choice.delta.content));
        for (const [pos, tc] of (choice.delta?.tool_calls ?? []).entries()) {
          const i = typeof tc.index === "number" ? tc.index : pos;
          calls[i] ??= { id: undefined, name: "", arguments: "" };
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].name += tc.function.name;
          if (tc.function?.arguments) calls[i].arguments += tc.function.arguments;
        }
        if (choice.finish_reason) {
          if (choice.finish_reason === "error") throw new RouteError("broken", null, null);
          finishReason = choice.finish_reason;
        }
      }
    }
    emit(filter.flush());
    return { text, toolCalls: calls.filter((c) => c && c.name), finishReason, model };
  } catch (err) {
    if (signal.aborted) throw err;
    const e = err instanceof RouteError ? err : new RouteError(timedOut ? "timeout" : "broken", null, null);
    e.spoke = spoke;
    throw e;
  } finally {
    if (firstTimer) clearTimeout(firstTimer);
    clearTimeout(totalTimer);
  }
}

/** One request that answers with a JSON object (for reading photos and booking texts). */
export async function completeJson(
  provider: CompatProvider,
  model: string,
  content: ChatContentPart[],
  maxTokens: number,
  signal: AbortSignal,
  opts: { totalMs: number; fetchFn: FetchFn },
): Promise<unknown> {
  const ctl = linked(signal);
  const timer = setTimeout(() => ctl.abort(), opts.totalMs);
  try {
    const res = await send(
      provider,
      {
        model,
        messages: [{ role: "user", content }],
        response_format: { type: "json_object" },
        [provider.maxTokensField]: maxTokens,
        stream: false,
        ...provider.extra(model),
      },
      ctl.signal,
      opts.fetchFn,
    );
    let body: { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new RouteError("broken", null, null);
    }
    const choice = body.choices?.[0];
    const text = typeof choice?.message?.content === "string" ? new ThinkFilter().push(choice.message.content + "\n") : "";
    return parseJsonObject(text);
  } catch (err) {
    if (signal.aborted) throw err;
    throw err instanceof RouteError ? err : new RouteError("timeout", null, null);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the first JSON object in a reply, even with words or code fences around it. */
export function parseJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

export type { ChatContentPart };

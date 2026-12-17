import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { AiChain, AiStreamBroken, AiUnavailable, jsonContent, type BedrockBackend, type ChainDeps } from "../src/ai/chain";
import {
  ThinkFilter,
  groqProvider,
  openRouterProvider,
  parseJsonObject,
  toChatMessages,
  toChatRequest,
  toClaudeMessage,
  trimHistory,
  type FetchFn,
} from "../src/ai/openaiCompat";
import { defaultRoutes, parseRoutes, type AiRoute } from "../src/ai/routes";
import { fitThinking } from "../src/tutor/claude";
import { buildParams, runTurn } from "../src/tutor/turn";
import { readBookingText } from "../src/tutor/bookingReader";
import { readPhoto } from "../src/tutor/vision";
import { makeContext, spoken } from "./fakes";
import { MemoryStore } from "./memoryStore";

const GROQ_KEY = "gsk_" + "a".repeat(40);
const OR_KEY = "sk-or-v1-" + "b".repeat(40);
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const OR_URL = "https://openrouter.ai/api/v1/chat/completions";

const SETTINGS = { model: "unused", effort: "low" as const, thinking: "adaptive" as const, eagerToolStreaming: true, maxCallSeconds: 900 };

function sse(chunks: unknown[], opts: { done?: boolean } = {}): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(": keep-alive\n\n"));
      for (const ch of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`));
      if (opts.done !== false) c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textChunks(model: string, pieces: string[], finish = "stop"): unknown[] {
  return [
    ...pieces.map((p) => ({ model, choices: [{ index: 0, delta: { content: p }, finish_reason: null }] })),
    { model, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ];
}

function errorResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message: "nope" } }), { status, headers });
}

/** A fetch that never answers until the request is aborted. */
const hanging: FetchFn = (_u, init) =>
  new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));

interface Seen {
  url: string;
  body: any;
  auth: string | null;
}

function fakeFetch(handlers: Record<string, ((body: any, n: number) => Response | Promise<Response>)[]>, seen: Seen[] = []): FetchFn {
  const counts: Record<string, number> = {};
  return async (url, init) => {
    const body = JSON.parse(String(init.body));
    seen.push({ url, body, auth: new Headers(init.headers).get("authorization") });
    const list = handlers[url] ?? [];
    const n = (counts[url] = (counts[url] ?? 0) + 1) - 1;
    const h = list[Math.min(n, list.length - 1)];
    if (!h) throw new Error(`unexpected request to ${url}`);
    return h(body, n);
  };
}

function chainDeps(over: Partial<ChainDeps> = {}): ChainDeps & { logs: { event: string; detail?: Record<string, unknown> }[] } {
  const logs: { event: string; detail?: Record<string, unknown> }[] = [];
  return {
    store: new MemoryStore(),
    log: (event, detail) => logs.push({ event, detail }),
    now: () => Date.parse("2026-12-14T10:00:00Z"),
    fetchFn: fakeFetch({}),
    compat: { groq: groqProvider(GROQ_KEY), openrouter: openRouterProvider(OR_KEY, false) },
    bedrock: null,
    dailyCaps: { anthropic: 0, groq: 900, cerebras: 0, openrouter: 45, bedrock: 0 },
    firstByteMs: 2000,
    historyMessages: 24,
    rateWaitMs: 0,
    compatMaxTokens: 1000,
    sleep: async () => undefined,
    logs,
    ...over,
  };
}

const ROUTES: AiRoute[] = [
  { provider: "groq", model: "qwen/qwen3.8-27b" },
  { provider: "groq", model: "openai/gpt-oss-120b" },
  { provider: "openrouter", model: "openrouter/free" },
];

function params(messages: MessageParam[] = [{ role: "user", content: [{ type: "text", text: "two x plus three equals seven" }] }]) {
  return buildParams(SETTINGS, messages, true);
}

describe("AI routes", () => {
  it("reads AI_ROUTES, keeps order, drops repeats and fills in the Claude model for bedrock", () => {
    expect(parseRoutes("groq:qwen/qwen3.8-27b, openrouter:openrouter/free ,groq:qwen/qwen3.8-27b, bedrock", "AI_ROUTES", "claude-x")).toEqual([
      { provider: "groq", model: "qwen/qwen3.8-27b" },
      { provider: "openrouter", model: "openrouter/free" },
      { provider: "bedrock", model: "claude-x" },
    ]);
    expect(() => parseRoutes("gemini:flash", "AI_ROUTES", "m")).toThrow(/unknown provider/);
    expect(() => parseRoutes("groq", "AI_ROUTES", "m")).toThrow(/give a model/);
    expect(() => parseRoutes(" , ", "AI_ROUTES", "m")).toThrow(/no routes/);
  });

  it("uses every free route that has a key, and Bedrock only when there is none", () => {
    expect(defaultRoutes({ groq: true, openrouter: true }, "m").map((r) => r.provider)).toEqual(["groq", "groq", "groq", "openrouter"]);
    expect(defaultRoutes({ groq: false, openrouter: false }, "m")).toEqual([{ provider: "bedrock", model: "m" }]);
  });

  it("refuses a route whose key is missing, and a key that isn't one", async () => {
    const { loadConfig } = await import("../src/config");
    const saved = { ...process.env };
    try {
      Object.assign(process.env, {
        PUBLIC_BASE_URL: "https://abc.lambda-url.us-east-1.on.aws",
        WS_URL: "wss://ws.execute-api.us-east-1.amazonaws.com/prod",
        TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
        TWILIO_AUTH_TOKEN: "t",
        TABLE_NAME: "kopallo-voice",
        CALLER_HASH_SECRET: "s".repeat(32),
        GROQ_API_KEY: GROQ_KEY,
      });
      const cfg = loadConfig();
      expect(cfg.aiRoutes.every((r) => r.provider === "groq")).toBe(true);
      expect(cfg.aiVisionRoutes).toEqual([{ provider: "groq", model: "qwen/qwen3.8-27b" }]);
      process.env.AI_ROUTES = "groq:openai/gpt-oss-20b, openrouter:openrouter/free";
      expect(() => loadConfig()).toThrow(/needs OPENROUTER_API_KEY/);
      process.env.GROQ_API_KEY = "my key";
      expect(() => loadConfig()).toThrow(/GROQ_API_KEY does not look like an API key/);
    } finally {
      process.env = saved;
    }
  });
});

describe("Converting to Groq and OpenRouter", () => {
  it("turns tool calls, tool results, errors and photos into chat messages, and drops thinking", () => {
    const messages: MessageParam[] = [
      { role: "user", content: [{ type: "text", text: "check this" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "", signature: "sig" },
          { type: "text", text: "Checking. " },
          { type: "tool_use", id: "toolu_1", name: "check_working", input: { lines: ["x = 2"] } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "line 1 ok" },
          { type: "text", text: "and this photo" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "read_study_log", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", is_error: true, content: [{ type: "text", text: "no log" }] }] },
    ];
    expect(toChatMessages("SYS", messages)).toEqual([
      { role: "system", content: "SYS" },
      { role: "user", content: "check this" },
      {
        role: "assistant",
        content: "Checking. ",
        tool_calls: [{ id: "toolu_1", type: "function", function: { name: "check_working", arguments: '{"lines":["x = 2"]}' } }],
      },
      { role: "tool", tool_call_id: "toolu_1", content: "line 1 ok" },
      {
        role: "user",
        content: [
          { type: "text", text: "and this photo" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
      { role: "assistant", content: null, tool_calls: [{ id: "toolu_2", type: "function", function: { name: "read_study_log", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "toolu_2", content: "ERROR: no log" },
    ]);
  });

  it("sends the tutor's tools as functions, without Claude-only fields, and sets each provider's own options", () => {
    const groqBody = toChatRequest(groqProvider(GROQ_KEY), "openai/gpt-oss-120b", params(), 24) as any;
    expect(groqBody.model).toBe("openai/gpt-oss-120b");
    expect(groqBody.stream).toBe(true);
    expect(groqBody.max_completion_tokens).toBe(2048);
    expect(groqBody.tool_choice).toBe("auto");
    expect(groqBody.reasoning_effort).toBe("low");
    expect(groqBody.include_reasoning).toBe(false);
    expect(groqBody.tools[0].type).toBe("function");
    expect(groqBody.tools[0].function.name).toBe("check_working");
    expect(JSON.stringify(groqBody)).not.toMatch(/cache_control|eager_input_streaming|thinking|output_config/);
    expect(groqBody.messages[0].role).toBe("system");
    expect(groqBody.messages[0].content).toMatch(/Kopallo/);

    const qwen = toChatRequest(groqProvider(GROQ_KEY), "qwen/qwen3.8-27b", params(), 24) as any;
    expect(qwen).toMatchObject({ reasoning_effort: "none", reasoning_format: "hidden" });

    const orBody = toChatRequest(openRouterProvider(OR_KEY, false), "openrouter/free", buildParams(SETTINGS, params().messages, false), 24) as any;
    expect(orBody.max_tokens).toBe(2048);
    expect(orBody.tool_choice).toBe("none");
    expect(orBody.provider).toEqual({ data_collection: "deny", require_parameters: true });
    expect((toChatRequest(openRouterProvider(OR_KEY, true), "x/y", params(), 24) as any).provider.data_collection).toBe("allow");
  });

  it("keeps the call's first note and the latest turns of a long call, cut where the learner spoke", () => {
    const msgs: MessageParam[] = [];
    for (let i = 0; i < 20; i++) {
      msgs.push({ role: "user", content: [{ type: "text", text: `u${i}` }] });
      msgs.push({ role: "assistant", content: [{ type: "text", text: `a${i}` }] });
    }
    msgs.push({ role: "user", content: [{ type: "text", text: "now" }] });
    const trimmed = trimHistory(msgs, 6);
    expect(trimmed[0]).toBe(msgs[0]);
    expect(trimmed[1].role).toBe("user");
    expect(JSON.stringify(trimmed[1])).toMatch(/some earlier turns of this call are left out/);
    expect(trimmed.at(-1)).toBe(msgs.at(-1));
    expect(trimmed.length).toBeLessThanOrEqual(8);
    // Short calls go whole.
    expect(trimHistory(msgs.slice(0, 5), 24)).toEqual(msgs.slice(0, 5));
  });

  it("never starts a trimmed history on a tool result", () => {
    const msgs: MessageParam[] = [{ role: "user", content: "first note" }];
    for (let i = 0; i < 10; i++) {
      msgs.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "check_working", input: {} }] });
      msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "ok" }] });
    }
    // No plain learner message in the window: nothing is cut.
    expect(trimHistory(msgs, 4)).toBe(msgs);
  });

  it("turns a reply with tool calls back into Claude's format with safe ids", () => {
    const m = toClaudeMessage({
      text: "Booking that now. ",
      toolCalls: [
        { id: "call.abc/1", name: "book_callback", arguments: '{"minutes_from_now":5}' },
        { id: undefined, name: "read_study_log", arguments: "not json" },
      ],
      finishReason: "stop",
      model: "qwen/qwen3.8-27b",
    });
    expect(m.stop_reason).toBe("tool_use");
    expect(m.content[0]).toMatchObject({ type: "text", text: "Booking that now. " });
    expect(m.content[1]).toMatchObject({ type: "tool_use", id: "call_abc_1", name: "book_callback", input: { minutes_from_now: 5 } });
    expect(m.content[2]).toMatchObject({ type: "tool_use", name: "read_study_log", input: {} });
    expect((m.content[2] as any).id).toMatch(/^call_1_[a-z0-9]+$/);
    expect(toClaudeMessage({ text: "hi", toolCalls: [], finishReason: "length", model: "m" }).stop_reason).toBe("max_tokens");
    expect(toClaudeMessage({ text: "", toolCalls: [], finishReason: "content_filter", model: "m" }).stop_reason).toBe("refusal");
  });

  it("keeps <think> parts out of what is spoken, even split across pieces", () => {
    const f = new ThinkFilter();
    const out = ["Hel", "lo <thi", "nk>secret ", "plan</th", "ink>there", " <", "b>"].map((d) => f.push(d)).join("") + f.flush();
    expect(out).toBe("Hello there <b>");
  });

  it("finds the JSON object in a wordy answer", () => {
    expect(parseJsonObject('Sure! ```json\n{"readable": true, "lines": ["x=1"]}\n```')).toEqual({ readable: true, lines: ["x=1"] });
    expect(parseJsonObject("no json here")).toBeNull();
  });

  it("spells out the schema and attaches the photo for JSON jobs", () => {
    const parts = jsonContent({ name: "photo", prompt: "Read it.", image: { bytes: new Uint8Array([1, 2, 3]), type: "image/png" }, schema: { type: "object" }, maxTokens: 10, timeoutMs: 100 });
    expect(parts[0]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } });
    expect((parts[1] as any).text).toMatch(/^Read it\.[\s\S]*JSON Schema[\s\S]*\{"type":"object"\}$/);
  });
});

describe("The AI chain", () => {
  it("streams Groq's words as they arrive and sends the key only in the Authorization header", async () => {
    const seen: Seen[] = [];
    const deps = chainDeps({ fetchFn: fakeFetch({ [GROQ_URL]: [() => sse(textChunks("qwen/qwen3.8-27b", ["Good ", "start! ", "<think>hmm</think>What next?"]))] }, seen) });
    const said: string[] = [];
    const msg = await new AiChain(deps).stream(ROUTES)(params(), (d) => said.push(d), new AbortController().signal);
    expect(said.join("")).toBe("Good start! What next?");
    expect(msg.stop_reason).toBe("end_turn");
    expect(msg.content).toEqual([{ type: "text", text: "Good start! What next?", citations: null }]);
    expect(seen[0].auth).toBe(`Bearer ${GROQ_KEY}`);
    expect(JSON.stringify(seen[0].body)).not.toContain(GROQ_KEY);
    expect(JSON.stringify(deps.logs)).not.toContain(GROQ_KEY);
  });

  it("puts streamed tool-call pieces together", async () => {
    const model = "openai/gpt-oss-120b";
    const chunks = [
      { model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "check_", arguments: "" } }] } }] },
      { model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "working", arguments: '{"lines":["2x' } }] } }] },
      { model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ' = 4"]}' } }] } }] },
      { model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const deps = chainDeps({ fetchFn: fakeFetch({ [GROQ_URL]: [() => sse(chunks)] }) });
    const msg = await new AiChain(deps).stream([{ provider: "groq", model }])(params(), () => undefined, new AbortController().signal);
    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.content).toEqual([{ type: "tool_use", id: "call_9", name: "check_working", input: { lines: ["2x = 4"] } }]);
  });

  it("moves to the next route on a 429, rests the limited one, and skips it next time", async () => {
    const seen: Seen[] = [];
    const deps = chainDeps({
      fetchFn: fakeFetch(
        {
          [GROQ_URL]: [
            () => errorResponse(429, { "retry-after": "40" }),
            (body) => sse(textChunks(body.model, ["From the second model."])),
            (body) => sse(textChunks(body.model, ["Again."])),
          ],
        },
        seen,
      ),
    });
    const chain = new AiChain(deps);
    const said: string[] = [];
    await chain.stream(ROUTES)(params(), (d) => said.push(d), new AbortController().signal);
    expect(said.join("")).toBe("From the second model.");
    expect(seen.map((s) => s.body.model)).toEqual(["qwen/qwen3.8-27b", "openai/gpt-oss-120b"]);
    expect(deps.logs).toContainEqual({
      event: "ai_route_failed",
      detail: expect.objectContaining({ route: "groq:qwen/qwen3.8-27b", kind: "rate", status: 429 }),
    });
    expect(await deps.store.getRecord("airest#groq:qwen/qwen3.8-27b", Math.floor(deps.now() / 1000))).toEqual({
      until: Math.floor(deps.now() / 1000) + 40,
    });

    // A second turn (even in a new Lambda run) skips the resting model.
    const fresh = new AiChain({ ...deps });
    await fresh.stream(ROUTES)(params(), () => undefined, new AbortController().signal);
    expect(seen.at(-1)!.body.model).toBe("openai/gpt-oss-120b");
  });

  it("moves on when a route says nothing in time, or fails with a server error", async () => {
    const seen: Seen[] = [];
    const deps = chainDeps({
      firstByteMs: 50,
      fetchFn: async (url, init) => {
        const body = JSON.parse(String(init.body));
        seen.push({ url, body, auth: null });
        if (body.model === "qwen/qwen3.8-27b") return hanging(url, init);
        if (body.model === "openai/gpt-oss-120b") return errorResponse(503);
        return sse(textChunks("some/free-model", ["OpenRouter here."]));
      },
    });
    const said: string[] = [];
    await new AiChain(deps).stream(ROUTES)(params(), (d) => said.push(d), new AbortController().signal);
    expect(said.join("")).toBe("OpenRouter here.");
    expect(seen.map((s) => s.url)).toEqual([GROQ_URL, GROQ_URL, OR_URL]);
    expect(deps.logs.filter((l) => l.event === "ai_route_failed").map((l) => l.detail!.kind)).toEqual(["timeout", "server"]);
    expect(deps.logs).toContainEqual({
      event: "ai_answer",
      detail: expect.objectContaining({ route: "openrouter:openrouter/free", after: 2 }),
    });
  });

  it("does not start over on another model once words were spoken", async () => {
    const chunks = [{ model: "m", choices: [{ index: 0, delta: { content: "Good " } }] }, { error: { code: 502, message: "upstream" } }];
    const seen: Seen[] = [];
    const deps = chainDeps({ fetchFn: fakeFetch({ [GROQ_URL]: [() => sse(chunks, { done: false })] }, seen) });
    const said: string[] = [];
    await expect(new AiChain(deps).stream(ROUTES)(params(), (d) => said.push(d), new AbortController().signal)).rejects.toBeInstanceOf(AiStreamBroken);
    expect(said).toEqual(["Good "]);
    expect(seen).toHaveLength(1);
  });

  it("treats OpenRouter's mid-stream error finish as a failure", async () => {
    const chunks = [{ model: "m", choices: [{ index: 0, delta: {}, finish_reason: "error" }] }];
    const deps = chainDeps({
      fetchFn: fakeFetch({ [OR_URL]: [() => sse(chunks)] }),
    });
    await expect(
      new AiChain(deps).stream([{ provider: "openrouter", model: "openrouter/free" }])(params(), () => undefined, new AbortController().signal),
    ).rejects.toBeInstanceOf(AiUnavailable);
    expect(deps.logs.at(-1)).toEqual({ event: "ai_all_failed", detail: expect.objectContaining({ tried: 1 }) });
  });

  it("stops using a route once its daily cap is used up", async () => {
    const seen: Seen[] = [];
    const deps = chainDeps({
      dailyCaps: { anthropic: 0, groq: 2, cerebras: 0, openrouter: 45, bedrock: 0 },
      fetchFn: fakeFetch({ [GROQ_URL]: [(b) => sse(textChunks(b.model, ["g"]))], [OR_URL]: [(b) => sse(textChunks(b.model, ["o"]))] }, seen),
    });
    const routes: AiRoute[] = [ROUTES[0], ROUTES[2]];
    const chain = new AiChain(deps);
    for (let i = 0; i < 3; i++) await chain.stream(routes)(params(), () => undefined, new AbortController().signal);
    expect(seen.map((s) => s.url)).toEqual([GROQ_URL, GROQ_URL, OR_URL]);
    expect(deps.logs).toContainEqual({ event: "ai_route_capped", detail: { route: "groq:qwen/qwen3.8-27b" } });
  });

  it("logs a rejected key and rests that route for ten minutes", async () => {
    const deps = chainDeps({ fetchFn: fakeFetch({ [GROQ_URL]: [() => errorResponse(401)], [OR_URL]: [(b) => sse(textChunks(b.model, ["ok"]))] }) });
    await new AiChain(deps).stream([ROUTES[0], ROUTES[2]])(params(), () => undefined, new AbortController().signal);
    expect(deps.logs).toContainEqual({ event: "ai_auth_failed", detail: { route: "groq:qwen/qwen3.8-27b" } });
    const rest = await deps.store.getRecord("airest#groq:qwen/qwen3.8-27b", 0);
    expect(rest!.until).toBe(Math.floor(deps.now() / 1000) + 600);
  });

  it("falls back to Bedrock last, and only when a route names it", async () => {
    const asked: MessageCreateParamsNonStreaming[] = [];
    const bedrock: BedrockBackend = {
      async stream(p, onText) {
        asked.push(p);
        onText("Claude here.");
        return toClaudeMessage({ text: "Claude here.", toolCalls: [], finishReason: "stop", model: p.model });
      },
      json: async () => ({}),
    };
    const deps = chainDeps({ bedrock, fetchFn: fakeFetch({ [GROQ_URL]: [() => errorResponse(500)] }) });
    const said: string[] = [];
    await new AiChain(deps).stream([ROUTES[0], { provider: "bedrock", model: "us.anthropic.claude-haiku-5-5" }])(params(), (d) => said.push(d), new AbortController().signal);
    expect(said.join("")).toBe("Claude here.");
    expect(asked[0].model).toBe("us.anthropic.claude-haiku-5-5");
  });

  it("stops at once when the turn is cancelled, without resting any route", async () => {
    const deps = chainDeps({ fetchFn: hanging });
    const ac = new AbortController();
    const p = new AiChain(deps).stream(ROUTES)(params(), () => undefined, ac.signal);
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toThrow();
    expect(deps.logs.filter((l) => l.event === "ai_route_failed")).toEqual([]);
  });
});

describe("Photos and booking texts on the free routes", () => {
  it("reads a photo with the vision route as a JSON object", async () => {
    const seen: Seen[] = [];
    const deps = chainDeps({
      fetchFn: fakeFetch(
        { [GROQ_URL]: [() => new Response(JSON.stringify({ choices: [{ message: { content: '{"readable":true,"lines":["2x + 3 = 7","x = 2"]}' } }] }))] },
        seen,
      ),
    });
    const chain = new AiChain(deps);
    const reading = await readPhoto((job) => chain.json([ROUTES[0]], job), { bytes: new Uint8Array([9]), type: "image/jpeg" });
    expect(reading).toEqual({ readable: true, lines: ["2x + 3 = 7", "x = 2"] });
    expect(seen[0].body.response_format).toEqual({ type: "json_object" });
    expect(seen[0].body.stream).toBe(false);
    expect(seen[0].body.messages[0].content[0].image_url.url).toBe("data:image/jpeg;base64,CQ==");
  });

  it("tries the next route when an answer isn't JSON, and throws when none can answer", async () => {
    const deps = chainDeps({
      fetchFn: fakeFetch({
        [GROQ_URL]: [() => new Response(JSON.stringify({ choices: [{ message: { content: "I think they want a call" } }] }))],
        [OR_URL]: [() => new Response(JSON.stringify({ choices: [{ message: { content: '{"action":"call","when":"soon","minutes_from_now":5,"date":"","time":""}' } }] }))],
      }),
    });
    const chain = new AiChain(deps);
    const req = await readBookingText((job) => chain.json([ROUTES[0], ROUTES[2]], job), "call me in 5", "Monday 14 December 2026, 10:00");
    expect(req).toEqual({ action: "call", when: "soon", minutesFromNow: 5 });

    const down = new AiChain(chainDeps({ fetchFn: fakeFetch({ [GROQ_URL]: [() => errorResponse(503)] }) }));
    await expect(readBookingText((job) => down.json([ROUTES[0]], job), "call me", "now")).rejects.toBeInstanceOf(AiUnavailable);
  });
});

describe("A whole turn on Groq", () => {
  it("runs a tool call and answers, with the tool result sent back in Groq's format", async () => {
    const seen: Seen[] = [];
    const model = "qwen/qwen3.8-27b";
    const deps = chainDeps({
      fetchFn: fakeFetch(
        {
          [GROQ_URL]: [
            () =>
              sse([
                { model, choices: [{ index: 0, delta: { content: "Let me check that. " } }] },
                {
                  model,
                  choices: [
                    {
                      index: 0,
                      delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "check_working", arguments: '{"lines":["2x + 3 = 7","2x = 4","x = 2"]}' } }] },
                    },
                  ],
                },
                { model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
              ]),
            () => sse(textChunks(model, ["Every line is right. ", "Well done!"])),
          ],
        },
        seen,
      ),
    });
    const chain = new AiChain(deps);
    const t = makeContext({ stream: chain.stream([{ provider: "groq", model }]) });
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "two x plus three is seven so x is two", "t1");

    expect(await runTurn(t.ctx.turn, "c1", "t1")).toBe("answered");
    const words = spoken(t.sent).map((f) => f.token).join("");
    expect(words).toContain("Let me check that.");
    expect(words).toContain("Well done!");
    const second = seen[1].body.messages;
    expect(second.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ id: "call_1", function: { name: "check_working" } }] });
    expect(second.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(second.at(-1).content).toMatch(/correct|right|ok/i);
  });
});

describe("Bedrock after another provider", () => {
  it("turns thinking off only when continuing a tool loop that another model started", () => {
    const base: MessageParam[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read_study_log", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "none" }] },
    ];
    expect(fitThinking(buildParams(SETTINGS, base, true)).thinking).toEqual({ type: "disabled" });
    const withThought: MessageParam[] = [
      base[0],
      { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }, ...(base[1].content as any)] },
      base[2],
    ];
    expect(fitThinking(buildParams(SETTINGS, withThought, true)).thinking).toEqual({ type: "adaptive" });
    // A fresh turn after a Groq answer keeps thinking on.
    const fresh: MessageParam[] = [base[0], { role: "assistant", content: [{ type: "text", text: "hi" }] }, { role: "user", content: "next" }];
    expect(fitThinking(buildParams(SETTINGS, fresh, true)).thinking).toEqual({ type: "adaptive" });
  });
});

import { describe, expect, it } from "vitest";
import type { Message, MessageCreateParamsNonStreaming, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { AiChain, type ChainDeps } from "../src/ai/chain";
import { groqProvider, type FetchFn } from "../src/ai/openaiCompat";
import { handleWs } from "../src/ws/handler";
import { buildParams, type StreamFn } from "../src/tutor/turn";
import { FEATURE_TOOLS } from "../src/features/tools";
import { ACCOUNT_SID, makeContext, testConfig, type Scripted } from "./fakes";
import { MemoryStore } from "./memoryStore";

// Round 18: Claude gets the same tools on every turn, so the start of each
// request (tools, then the system prompt, then the earlier conversation)
// stays the same and is read from the cache at a tenth of the price.

const LINE = "+12723980306";
const LEARNER = "+27821234567";
const T0 = Date.UTC(2027, 0, 20, 8, 0);
const SETTINGS = { model: "claude-haiku-5-5", effort: "low" as const, thinking: "adaptive" as const, eagerToolStreaming: true, maxCallSeconds: 900 };

function text(t: string, usage?: Message["usage"]): Scripted {
  return {
    deltas: t.match(/.{1,7}/gs)!,
    message: { content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn", ...(usage ? { usage } : {}) } as never,
  };
}

/** A scripted stream that also keeps the tools the free routes would get. */
function recordingStream(replies: Scripted[], calls: MessageCreateParamsNonStreaming[], free: (string[] | undefined)[]): StreamFn {
  let i = 0;
  return async (params, onText, _signal, _onWait, freeRouteTools) => {
    calls.push(structuredClone(params));
    free.push(freeRouteTools ? [...freeRouteTools].sort() : undefined);
    const r = replies[i++];
    if (!r) throw new Error("No more scripted replies");
    for (const d of r.deltas) onText(d);
    return {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: params.model,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      ...r.message,
    } as Message;
  };
}

async function onCall(replies: Scripted[]) {
  const calls: MessageCreateParamsNonStreaming[] = [];
  const free: (string[] | undefined)[] = [];
  const t = makeContext({ cfg: testConfig({ callbackLines: [LINE] }), now: () => T0, stream: recordingStream(replies, calls, free) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", T0);
  const ws = (body: unknown) =>
    handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(body) } as never);
  await ws({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: LINE });
  t.sent.length = 0;
  const say = (words: string) => ws({ type: "prompt", voicePrompt: words, last: true });
  return { t, calls, free, say };
}

const names = (p: MessageCreateParamsNonStreaming) => (p.tools ?? []).map((x) => (x as { name: string }).name);

/** A copy without cache_control marks, and with string content as one text block. */
function plain(x: unknown): unknown {
  return JSON.parse(JSON.stringify(x), (k, v) => (k === "cache_control" ? undefined : v));
}
function blocks(m: MessageParam): unknown[] {
  return (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content).map(plain);
}

/**
 * Checks that what request `a` cached (everything up to its last breakpoint)
 * is exactly the start of request `b`, so `b` can read it from the cache.
 */
function cachedPrefixReused(a: MessageCreateParamsNonStreaming, b: MessageCreateParamsNonStreaming) {
  expect(plain(b.tools)).toEqual(plain(a.tools));
  expect(plain(b.system)).toEqual(plain(a.system));
  const lastA = a.messages.length - 1;
  for (let i = 0; i < lastA; i++) expect(plain(b.messages[i])).toEqual(plain(a.messages[i]));
  const aBlocks = a.messages[lastA].content as { cache_control?: unknown }[];
  const bp = aBlocks.findIndex((x) => x.cache_control);
  expect(bp).toBeGreaterThanOrEqual(0);
  expect(blocks(b.messages[lastA]).slice(0, bp + 1)).toEqual(blocks(a.messages[lastA]).slice(0, bp + 1));
}

describe("the same tools for Claude on every turn", () => {
  it("sends every tool on every turn, in the same order, and the free routes still get only what the turn needs", async () => {
    const { calls, free, say } = await onCall([text("Sure, what's the problem?"), text("Okay, I'll call you back tomorrow at four.")]);
    await say("hello there");
    await say("can you call me back tomorrow at 4");
    expect(calls).toHaveLength(2);
    const all = ["check_working", ...FEATURE_TOOLS.map((x) => x.name)];
    expect(names(calls[0])).toEqual(all);
    expect(names(calls[1])).toEqual(all);
    expect(JSON.stringify(calls[1].tools)).toBe(JSON.stringify(calls[0].tools));
    expect(JSON.stringify(calls[1].system)).toBe(JSON.stringify(calls[0].system));
    expect(free[0]).toEqual([]);
    expect(free[1]).toContain("book_callback");
    expect(free[1]).not.toContain("file_report");
  });

  it("puts a checker note after the learner's words, with the cache mark before it, so the next turn reuses the cached start", async () => {
    const { calls, say } = await onCall([
      text("Great, let's solve 2x + 3 = 11. What's your first step?"),
      text("Not quite, check that subtraction again."),
      text("Yes, that's right."),
    ]);
    await say("help me solve 2x plus 3 equals 11");
    await say("two x equals seven");
    await say("two x equals eight");
    expect(calls).toHaveLength(3);
    const last = calls[1].messages.at(-1)!.content as { type: string; text?: string; cache_control?: unknown }[];
    expect(last.at(-1)!.text).toMatch(/is WRONG/);
    expect(last.at(-1)!.cache_control).toBeUndefined();
    expect(last.at(-2)!.cache_control).toEqual({ type: "ephemeral" });
    cachedPrefixReused(calls[0], calls[1]);
    cachedPrefixReused(calls[1], calls[2]);
  });

  it("logs how much of Claude's prompt came from the cache", async () => {
    const { t, say } = await onCall([
      text("Sure.", { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 } as Message["usage"]),
    ]);
    await say("hello");
    const s = t.logs.find((l) => l.event === "turn_summary")!.detail!;
    expect(s).toMatchObject({ cacheReadTokens: 900, inputTokens: 100, cachePct: 90 });
  });

  it("marks the system prompt and the newest message for caching, and a request with every tool is big enough to cache", () => {
    const p = buildParams(SETTINGS, [{ role: "user", content: "hello" }], true);
    expect((p.system as { cache_control?: unknown }[])[0].cache_control).toEqual({ type: "ephemeral" });
    // Claude Haiku 5.5 caches nothing under 512 tokens (about 4 characters a token).
    expect(JSON.stringify({ tools: p.tools, system: p.system }).length).toBeGreaterThan(512 * 4);
  });
});

describe("the free routes", () => {
  it("give Groq check_working and only the tools this turn needs", async () => {
    const seen: any[] = [];
    const url = "https://api.groq.com/openai/v1/chat/completions";
    const model = "qwen/qwen3.8-27b";
    const fetchFn: FetchFn = async (u, init) => {
      seen.push(JSON.parse(String(init.body)));
      if (u !== url) throw new Error(`unexpected ${u}`);
      const enc = new TextEncoder();
      const chunks = [
        { model, choices: [{ index: 0, delta: { content: "Okay." }, finish_reason: null }] },
        { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const ch of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`));
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const deps: ChainDeps = {
      store: new MemoryStore(),
      log: () => undefined,
      now: () => Date.parse("2026-12-17T10:00:00Z"),
      fetchFn,
      compat: { groq: groqProvider("gsk_" + "a".repeat(40)) },
      bedrock: null,
      dailyCaps: { anthropic: 0, groq: 900, cerebras: 0, openrouter: 45, bedrock: 0 },
      firstByteMs: 2000,
      historyMessages: 24,
      rateWaitMs: 0,
      compatMaxTokens: 1000,
      sleep: async () => undefined,
    };
    const params = buildParams(SETTINGS, [{ role: "user", content: "call me back tomorrow" }], true);
    await new AiChain(deps).stream([{ provider: "groq", model }])(params, () => undefined, new AbortController().signal, undefined, new Set(["book_callback"]));
    expect(seen[0].tools.map((x: any) => x.function.name)).toEqual(["check_working", "book_callback"]);
  });
});

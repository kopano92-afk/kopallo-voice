import { describe, expect, it } from "vitest";
import type { Message, MessageCreateParamsNonStreaming, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { AiChain, AiStreamBroken, haikuCostUsd, tokenUse, type ChainDeps } from "../src/ai/chain";
import { groqProvider, RouteError, type FetchFn } from "../src/ai/openaiCompat";
import { defaultRoutes, defaultVisionRoutes, parseRoutes, type AiRoute } from "../src/ai/routes";
import { loadConfig } from "../src/config";
import { anthropicBackend, voiceTurnParams } from "../src/tutor/claude";
import { SYSTEM_PROMPT } from "../src/tutor/prompt";
import { buildParams, runTurn } from "../src/tutor/turn";
import { pickTools } from "../src/tutor/toolPick";
import { welcomeFor, callbackWelcome } from "../src/twilio/photoWay";
import { ACCOUNT_SID, makeContext, scriptedStream, type Scripted } from "./fakes";
import { MemoryStore } from "./memoryStore";

const GROQ_KEY = "gsk_" + "a".repeat(40);
const ANT_KEY = "sk-ant-api03-" + "k".repeat(80);
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const HAIKU: AiRoute = { provider: "anthropic", model: "claude-haiku-5-5" };
const GROQ: AiRoute = { provider: "groq", model: "qwen/qwen3.8-27b" };
const SETTINGS = { model: "unused", effort: "low" as const, thinking: "adaptive" as const, eagerToolStreaming: true, maxCallSeconds: 900 };

// ---- A fake Anthropic client --------------------------------------------------

interface Reply {
  deltas: string[];
  stop?: string;
  usage?: Record<string, number>;
  /** Never sends a stream event, as if the API stalled. */
  hang?: boolean;
  /** Throws this before any event, as the SDK does for an HTTP error. */
  error?: unknown;
}

function fakeClient(replies: Reply[], seen: MessageCreateParamsNonStreaming[] = []) {
  let i = 0;
  const client = {
    messages: {
      stream(params: MessageCreateParamsNonStreaming, opts: { signal: AbortSignal }) {
        seen.push(structuredClone(params));
        const r = replies[i++];
        if (!r) throw new Error("No more fake replies");
        const handlers: Record<string, ((x?: unknown) => void)[]> = {};
        const s = {
          on(event: string, cb: (x?: unknown) => void) {
            (handlers[event] ??= []).push(cb);
            return s;
          },
          async finalMessage(): Promise<Message> {
            if (r.error) throw r.error;
            if (r.hang) {
              return new Promise((_res, rej) =>
                opts.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "APIUserAbortError" }))),
              );
            }
            for (const d of r.deltas) {
              for (const f of handlers.streamEvent ?? []) f();
              for (const f of handlers.text ?? []) f(d);
            }
            return {
              id: "msg_fake",
              type: "message",
              role: "assistant",
              model: params.model,
              content: r.deltas.length ? [{ type: "text", text: r.deltas.join(""), citations: null }] : [],
              stop_reason: r.stop ?? "end_turn",
              stop_sequence: null,
              usage: r.usage ?? { input_tokens: 2400, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            } as unknown as Message;
          },
        };
        return s;
      },
    },
  };
  return () => client as never;
}

function sse(chunks: unknown[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const groqSays = (text: string): FetchFn => async (url, init) => {
  expect(url).toBe(GROQ_URL);
  const model = JSON.parse(String(init.body)).model;
  return sse([
    { model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ]);
};

function chainDeps(over: Partial<ChainDeps> = {}): ChainDeps & { logs: { event: string; detail?: Record<string, unknown> }[] } {
  const logs: { event: string; detail?: Record<string, unknown> }[] = [];
  return {
    store: new MemoryStore(),
    log: (event, detail) => logs.push({ event, detail }),
    now: () => Date.parse("2026-12-17T10:00:00Z"),
    fetchFn: groqSays("Groq here."),
    compat: { groq: groqProvider(GROQ_KEY) },
    bedrock: null,
    anthropic: null,
    dailyCaps: { anthropic: 0, groq: 0, cerebras: 0, openrouter: 0, bedrock: 0 },
    firstByteMs: 2000,
    historyMessages: 24,
    rateWaitMs: 0,
    compatMaxTokens: 600,
    sleep: async () => undefined,
    logs,
    ...over,
  };
}

const learner = (t: string): MessageParam => ({ role: "user", content: [{ type: "text", text: t }] });
const tutor = (t: string): MessageParam => ({ role: "assistant", content: [{ type: "text", text: t }] });
const params = (msgs: MessageParam[] = [learner("two x plus three equals seven")]) => buildParams(SETTINGS, msgs, true);

async function ask(chain: AiChain, routes: AiRoute[], p = params()) {
  let said = "";
  const message = await chain.stream(routes)(p, (d) => (said += d), new AbortController().signal);
  return { message, said };
}

// ---- Routes and config --------------------------------------------------------

describe("Claude Haiku 5.5 through Anthropic's API", () => {
  it("goes first when ANTHROPIC_API_KEY is set, before Groq, Cerebras and OpenRouter", () => {
    const keys = { anthropic: true, groq: true, cerebras: true, openrouter: true };
    expect(defaultRoutes(keys, "claude").map((r) => r.provider)).toEqual([
      "anthropic",
      "groq",
      "groq",
      "groq",
      "cerebras",
      "cerebras",
      "openrouter",
    ]);
    expect(defaultRoutes(keys, "claude")[0].model).toBe("claude-haiku-5-5");
    expect(defaultVisionRoutes(keys, "claude")[0]).toEqual(HAIKU);
    expect(defaultRoutes({ groq: true, openrouter: false }, "claude").some((r) => r.provider === "anthropic")).toBe(false);
  });

  it("reads a bare 'anthropic' in AI_ROUTES as Claude Haiku 5.5", () => {
    expect(parseRoutes("anthropic, groq:openai/gpt-oss-120b", "AI_ROUTES", "x")).toEqual([
      HAIKU,
      { provider: "groq", model: "openai/gpt-oss-120b" },
    ]);
  });

  it("reads ANTHROPIC_API_KEY and CLAUDE_DAILY_CAP, and refuses an anthropic route without the key", () => {
    const saved = { ...process.env };
    const base = {
      PUBLIC_BASE_URL: "https://abc123.lambda-url.us-east-1.on.aws",
      WS_URL: "wss://abc.execute-api.us-east-1.amazonaws.com/production",
      TABLE_NAME: "kopallo-voice",
      CALLER_HASH_SECRET: "x".repeat(40),
      TWILIO_ACCOUNT_SID: ACCOUNT_SID,
      TWILIO_AUTH_TOKEN: "a".repeat(32),
      GROQ_API_KEY: GROQ_KEY,
    };
    try {
      for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_DAILY_CAP", "AI_ROUTES", "AI_VISION_ROUTES", "CEREBRAS_API_KEY", "OPENROUTER_API_KEY"]) {
        delete process.env[k];
      }
      Object.assign(process.env, base, { ANTHROPIC_API_KEY: ANT_KEY });
      const on = loadConfig();
      expect(on.anthropicApiKey).toBe(ANT_KEY);
      expect(on.aiRoutes[0]).toEqual(HAIKU);
      expect(on.aiRoutes.slice(1).every((r) => r.provider === "groq")).toBe(true);
      expect(on.aiVisionRoutes[0]).toEqual(HAIKU);
      expect(on.claudeDailyCap).toBe(1000);
      process.env.CLAUDE_DAILY_CAP = "300";
      expect(loadConfig().claudeDailyCap).toBe(300);
      delete process.env.ANTHROPIC_API_KEY;
      const off = loadConfig();
      expect(off.anthropicApiKey).toBeNull();
      expect(off.aiRoutes.some((r) => r.provider === "anthropic")).toBe(false);
      process.env.AI_ROUTES = "anthropic";
      expect(() => loadConfig()).toThrow(/ANTHROPIC_API_KEY/);
    } finally {
      process.env = saved;
    }
  });

  it("asks for a voice turn with no thinking and low effort", () => {
    const p = voiceTurnParams(params());
    expect(p.thinking).toEqual({ type: "disabled" });
    expect(p.output_config?.effort).toBe("low");
  });
});

// ---- The backend --------------------------------------------------------------

describe("the Anthropic backend in the chain", () => {
  it("streams Haiku's words and logs real tokens and the cost", async () => {
    const seen: MessageCreateParamsNonStreaming[] = [];
    const anthropic = anthropicBackend(ANT_KEY, 2000, fakeClient([{ deltas: ["Two x ", "is four."] }], seen));
    const deps = chainDeps({ anthropic });
    const { message, said } = await ask(new AiChain(deps), [HAIKU, GROQ]);
    expect(said).toBe("Two x is four.");
    expect(message.model).toBe("anthropic:claude-haiku-5-5");
    expect(seen[0].model).toBe("claude-haiku-5-5");
    expect(seen[0].max_tokens).toBe(600);
    expect(seen[0].thinking).toEqual({ type: "disabled" });
    expect(seen[0].output_config?.effort).toBe("low");
    const answer = deps.logs.find((l) => l.event === "ai_answer")!.detail!;
    expect(answer).toMatchObject({ route: "anthropic:claude-haiku-5-5", inputTokens: 2400, outputTokens: 60 });
    // 2,400 input at $0.10 per million plus 60 output at $0.50 per million.
    expect(answer.estUsd).toBeCloseTo(0.00027, 6);
    expect(JSON.stringify(deps.logs)).not.toContain(ANT_KEY);
  });

  it("moves on to Groq when Haiku refuses before saying anything", async () => {
    const anthropic = anthropicBackend(ANT_KEY, 2000, fakeClient([{ deltas: [], stop: "refusal" }]));
    const deps = chainDeps({ anthropic });
    const { said, message } = await ask(new AiChain(deps), [HAIKU, GROQ]);
    expect(said).toBe("Groq here.");
    expect(message.model).toBe("groq:qwen/qwen3.8-27b");
    expect(deps.logs.find((l) => l.event === "ai_route_failed")!.detail).toMatchObject({ route: "anthropic:claude-haiku-5-5", kind: "refused" });
  });

  it("does not start another model after Haiku spoke and then refused", async () => {
    const anthropic = anthropicBackend(ANT_KEY, 2000, fakeClient([{ deltas: ["Well, "], stop: "refusal" }]));
    const deps = chainDeps({ anthropic });
    await expect(ask(new AiChain(deps), [HAIKU, GROQ])).rejects.toBeInstanceOf(AiStreamBroken);
  });

  it("gives up on Haiku when no word comes within the first-word time, and Groq answers", async () => {
    const anthropic = anthropicBackend(ANT_KEY, 30, fakeClient([{ deltas: [], hang: true }]));
    const deps = chainDeps({ anthropic });
    const { said } = await ask(new AiChain(deps), [HAIKU, GROQ]);
    expect(said).toBe("Groq here.");
    expect(deps.logs.find((l) => l.event === "ai_route_failed")!.detail).toMatchObject({ kind: "timeout" });
  });

  it("rests Haiku for the retry-after time on a 429, and treats a 402 like a key problem", async () => {
    const busy = Object.assign(new Error("rate"), { status: 429, headers: new Headers({ "retry-after": "20" }) });
    const deps = chainDeps({ anthropic: anthropicBackend(ANT_KEY, 2000, fakeClient([{ deltas: [], error: busy }])) });
    expect((await ask(new AiChain(deps), [HAIKU, GROQ])).said).toBe("Groq here.");
    expect(deps.logs.find((l) => l.event === "ai_route_failed")!.detail).toMatchObject({ kind: "rate", status: 429, retryAfterSec: 20 });

    const noCredit = Object.assign(new Error("credit"), { status: 402 });
    const deps2 = chainDeps({ anthropic: anthropicBackend(ANT_KEY, 2000, fakeClient([{ deltas: [], error: noCredit }])) });
    expect((await ask(new AiChain(deps2), [HAIKU, GROQ])).said).toBe("Groq here.");
    expect(deps2.logs.some((l) => l.event === "ai_auth_failed")).toBe(true);
  });

  it("stops asking Haiku once CLAUDE_DAILY_CAP requests are used today", async () => {
    const anthropic = anthropicBackend(ANT_KEY, 2000, fakeClient([{ deltas: ["One."] }, { deltas: ["Two."] }]));
    const deps = chainDeps({ anthropic, dailyCaps: { anthropic: 1, groq: 0, cerebras: 0, openrouter: 0, bedrock: 0 } });
    const chain = new AiChain(deps);
    expect((await ask(chain, [HAIKU, GROQ])).said).toBe("One.");
    expect((await ask(chain, [HAIKU, GROQ])).said).toBe("Groq here.");
    expect(deps.logs.find((l) => l.event === "ai_route_capped")!.detail).toEqual({ route: "anthropic:claude-haiku-5-5" });
  });

  it("is never used without a key", async () => {
    const deps = chainDeps({ anthropic: null });
    expect((await ask(new AiChain(deps), [HAIKU, GROQ])).said).toBe("Groq here.");
    expect(deps.logs.some((l) => l.event === "ai_route_failed")).toBe(false);
  });
});

describe("token counts and cost", () => {
  it("reads Claude's usage, cache reads included, and prices only Haiku 5.5", () => {
    const use = tokenUse({ usage: { input_tokens: 500, output_tokens: 80, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 } } as never);
    expect(use).toEqual({ input: 500, output: 80, cacheRead: 2000, cacheWrite: 0 });
    // 500 × 0.10 + 80 × 0.50 + 2000 × 0.01, per million.
    expect(haikuCostUsd("claude-haiku-5-5", use)).toBeCloseTo(0.00011, 8);
    expect(haikuCostUsd("qwen/qwen3.8-27b", use)).toBeNull();
    expect(tokenUse({} as never)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("puts the turn's tokens in turn_summary", async () => {
    const t = makeContext({
      stream: scriptedStream([
        {
          deltas: ["x is two."],
          message: {
            content: [{ type: "text", text: "x is two.", citations: null }],
            stop_reason: "end_turn",
            usage: { input_tokens: 2100, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as never,
          },
        } satisfies Scripted,
      ]),
    });
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "two x equals four", "t1");
    expect(await runTurn(t.ctx.turn, "c1", "t1")).toBe("answered");
    const summary = t.logs.find((l) => l.event === "turn_summary")!.detail!;
    expect(summary).toMatchObject({ inputTokens: 2100, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});

// ---- Telling learners it's an AI ----------------------------------------------

describe("saying Kopallo is an AI (Anthropic's rule for products used by minors)", () => {
  it("says AI in the greeting, the call-back greeting and the prompt", () => {
    for (const way of ["text", "web", "none"] as const) {
      expect(welcomeFor(way)).toMatch(/\bAI\b/);
      expect(callbackWelcome(way, false)).toMatch(/\bAI\b/);
    }
    expect(SYSTEM_PROMPT).toMatch(/AI tutor called Kopallo, not a person/);
    expect(SYSTEM_PROMPT).toMatch(/never claim to be human/);
  });
});

// ---- What a call costs on Haiku 5.5 -------------------------------------------

describe("prompt size per turn, for the cost estimate", () => {
  // A worked call: the learner and Kopallo take turns on one equation.
  const lines = [
    ["Hi, I need help with solving for x, 3x minus 5 equals 10.", "Sure! What do you think we do first with the minus 5?"],
    ["Add 5 to both sides?", "Yes! So what do you get on the right?"],
    ["15. So 3x equals 15.", "Exactly. And then?"],
    ["Divide by 3, x equals 5.", "Brilliant, x is 5. Can you check it by putting 5 back in?"],
    ["3 times 5 is 15, minus 5 is 10. Yes!", "Perfect. Want to try a harder one, with x on both sides?"],
    ["Okay, 2x plus 7 equals 5x minus 2.", "Nice. Which side would you move the x terms to?"],
    ["The right, so 7 plus 2 equals 3x.", "Good thinking. So 9 equals 3x. What's x?"],
    ["3.", "Spot on! Want me to explain why we keep the x on the side with more x's?"],
  ];

  function history(turns: number): MessageParam[] {
    const out: MessageParam[] = [];
    for (let i = 0; i < turns; i++) {
      const [l, k] = lines[i % lines.length];
      out.push(learner(l));
      if (i < turns - 1) out.push(tutor(k));
    }
    return out;
  }

  function size(turns: number) {
    const msgs = history(turns);
    const last = msgs[msgs.length - 1];
    const words = typeof last.content === "string" ? last.content : (last.content[0] as { text: string }).text;
    const p = buildParams(SETTINGS, msgs, true, null, pickTools(words, ""));
    return JSON.stringify({ system: p.system, tools: p.tools, messages: p.messages }).length;
  }

  it("prints the prompt size of a first turn and of turns deep into a call", () => {
    const sizes = { first: size(1), turn8: size(8), turn15: size(15), turn40: size(40), systemChars: SYSTEM_PROMPT.length };
    // Shown with `npx vitest run test/round16.test.ts`; the report uses these numbers.
    console.log("PROMPT_SIZES", JSON.stringify(sizes));
    expect(sizes.first).toBeGreaterThan(1000);
    expect(sizes.turn40).toBeGreaterThan(sizes.first);
  });
});

// A 402 from Anthropic means the prepaid credit ran out; the next route answers.
describe("RouteError kinds", () => {
  it("has a refused kind", () => {
    expect(new RouteError("refused", null, null).kind).toBe("refused");
  });
});

import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { AiChain, AiUnavailable, type ChainDeps } from "../src/ai/chain";
import { cerebrasProvider, groqProvider, type FetchFn } from "../src/ai/openaiCompat";
import { defaultRoutes, type AiRoute } from "../src/ai/routes";
import { loadConfig } from "../src/config";
import { handleWs } from "../src/ws/handler";
import { BUSY_CARRY_HEAD, BUSY_DEFAULT, BUSY_WORDS, buildParams, END_GOODBYE, runTurn } from "../src/tutor/turn";
import { lastAssistantText, pickTools } from "../src/tutor/toolPick";
import { runQuiet } from "../src/features/quiet";
import { checkHangKey } from "../src/features/checkBack";
import { timerKey } from "../src/features/timer";
import { readSet } from "../src/features/practice";
import { checkSet } from "../src/features/practice";
import { callerKey } from "../src/callerKey";
import { detectLanguage } from "../src/features/languageFollow";
import {
  GOODBYE_LINES,
  makeQuestions,
  offerKey,
  readPracticeAsk,
  readTimeAsk,
  yesOrNo,
} from "../src/features/flow";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";
import { MemoryStore } from "./memoryStore";

const LINE = "+12723980306";
const LEARNER = "+27821234567";
const SECRET = "x".repeat(40);
const KEY = callerKey(SECRET, LEARNER);
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);

function liveConfig(over = {}) {
  return testConfig({
    callbackLines: [LINE],
    schedulerRoleArn: "arn:aws:iam::123456789012:role/kopallo-scheduler",
    callbackTargetArn: "arn:aws:lambda:us-east-1:123456789012:function:kopallo-voice",
    memoryDays: 30,
    recapFrom: LINE,
    ...over,
  });
}

function text(t: string): Scripted {
  return { deltas: t.match(/.{1,7}/gs)!, message: { content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn" } };
}

const ws = (t: ReturnType<typeof makeContext>, body: unknown, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId }, headers: {}, body: JSON.stringify(body) } as never);
const setupFrame = () => ({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: LINE });
const say = (t: ReturnType<typeof makeContext>, words: string) => ws(t, { type: "prompt", voicePrompt: words, last: true });

/** A call on the live line, with the AI scripted (an empty script throws if the AI is asked anything). */
async function onCall(replies: Scripted[] = [], cfg = liveConfig(), calls: MessageCreateParamsNonStreaming[] = []) {
  const t = makeContext({ cfg, now: () => T0, stream: scriptedStream(replies, calls) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", T0);
  await ws(t, setupFrame());
  t.sent.length = 0;
  return t;
}

const said = (t: ReturnType<typeof makeContext>) =>
  spoken(t.sent)
    .filter((f) => f.type === "text")
    .map((f) => f.token)
    .join("");
const ended = (t: ReturnType<typeof makeContext>) => spoken(t.sent).find((f) => f.type === "end");

// ---- Cerebras -----------------------------------------------------------------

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
const textChunks = (model: string, words: string) => [
  { model, choices: [{ index: 0, delta: { content: words }, finish_reason: null }] },
  { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
];
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const CEREBRAS_URL = "https://api.cerebras.ai/v1/chat/completions";
const SETTINGS = { model: "unused", effort: "low" as const, thinking: "adaptive" as const, eagerToolStreaming: true, maxCallSeconds: 900 };

function chainDeps(fetchFn: FetchFn): ChainDeps & { logs: { event: string; detail?: Record<string, unknown> }[] } {
  const logs: { event: string; detail?: Record<string, unknown> }[] = [];
  return {
    store: new MemoryStore(),
    log: (event, detail) => logs.push({ event, detail }),
    now: () => Date.parse("2026-12-16T10:00:00Z"),
    fetchFn,
    compat: { groq: groqProvider("gsk_" + "a".repeat(40)), cerebras: cerebrasProvider("csk-" + "c".repeat(40)) },
    bedrock: null,
    dailyCaps: { anthropic: 0, groq: 0, cerebras: 0, openrouter: 0, bedrock: 0 },
    firstByteMs: 2000,
    historyMessages: 12,
    rateWaitMs: 0,
    compatMaxTokens: 600,
    sleep: async () => undefined,
    logs,
  };
}

const ROUTES: AiRoute[] = [
  { provider: "groq", model: "qwen/qwen3.8-27b" },
  { provider: "cerebras", model: "qwen-3.8-27b" },
  { provider: "cerebras", model: "gpt-oss-120b" },
];

function params(): MessageCreateParamsNonStreaming {
  return buildParams(SETTINGS, [{ role: "user", content: [{ type: "text", text: "two x plus three equals seven" }] }], true, null, new Set());
}

describe("Cerebras as the backup after Groq", () => {
  it("comes after Groq and before OpenRouter when its key is set, and is off without it", () => {
    const routes = defaultRoutes({ groq: true, cerebras: true, openrouter: true }, "claude");
    expect(routes.map((r) => r.provider)).toEqual(["groq", "groq", "groq", "cerebras", "cerebras", "openrouter"]);
    expect(routes.filter((r) => r.provider === "cerebras").map((r) => r.model)).toEqual(["qwen-3.8-27b", "gpt-oss-120b"]);
    expect(defaultRoutes({ groq: true, openrouter: false }, "claude").some((r) => r.provider === "cerebras")).toBe(false);
  });

  it("reads CEREBRAS_API_KEY from the environment and refuses a Cerebras route without it", () => {
    const saved = { ...process.env };
    const base = {
      PUBLIC_BASE_URL: "https://abc123.lambda-url.us-east-1.on.aws",
      WS_URL: "wss://abc.execute-api.us-east-1.amazonaws.com/production",
      TABLE_NAME: "kopallo-voice",
      CALLER_HASH_SECRET: SECRET,
      TWILIO_ACCOUNT_SID: ACCOUNT_SID,
      TWILIO_AUTH_TOKEN: "a".repeat(32),
      GROQ_API_KEY: "gsk_" + "a".repeat(40),
    };
    try {
      for (const k of ["CEREBRAS_API_KEY", "AI_ROUTES", "AI_MAX_TOKENS", "LOG_SPEECH", "OPENROUTER_API_KEY"]) delete process.env[k];
      Object.assign(process.env, base, { CEREBRAS_API_KEY: "csk-" + "c".repeat(40) });
      const on = loadConfig();
      expect(on.cerebrasApiKey).toBe("csk-" + "c".repeat(40));
      expect(on.aiRoutes.map((r) => r.provider)).toContain("cerebras");
      delete process.env.CEREBRAS_API_KEY;
      const off = loadConfig();
      expect(off.cerebrasApiKey).toBeNull();
      expect(off.aiRoutes.some((r) => r.provider === "cerebras")).toBe(false);
      expect(off.aiMaxTokens).toBe(600);
      expect(off.logSpeech).toBe(false);
      process.env.AI_ROUTES = "cerebras:qwen-3.8-27b";
      expect(() => loadConfig()).toThrow();
    } finally {
      process.env = saved;
    }
  });

  it("asks Cerebras with max_completion_tokens and no long thinking before speaking", async () => {
    const seen: { url: string; body: any }[] = [];
    const deps = chainDeps(async (url, init) => {
      const body = JSON.parse(String(init.body));
      seen.push({ url, body });
      return sse(textChunks(body.model, "Hi"));
    });
    await new AiChain(deps).stream([ROUTES[1]])(params(), () => undefined, new AbortController().signal);
    expect(seen[0].url).toBe(CEREBRAS_URL);
    expect(seen[0].body.max_completion_tokens).toBe(600);
    expect(seen[0].body.reasoning_effort).toBe("none");
  });

  it("goes Groq, then Cerebras, skips a rate-limited route for the rest of the turn, and logs the route that answered", async () => {
    const seen: string[] = [];
    const deps = chainDeps(async (url, init) => {
      const body = JSON.parse(String(init.body));
      seen.push(`${url === GROQ_URL ? "groq" : "cerebras"}:${body.model}`);
      if (url === GROQ_URL) return new Response("{}", { status: 429, headers: { "retry-after": "20", "x-ratelimit-remaining-tokens": "0" } });
      return sse(textChunks(body.model, "From Cerebras."));
    });
    const out: string[] = [];
    const msg = await new AiChain(deps).stream(ROUTES)(params(), (d) => out.push(d), new AbortController().signal);
    expect(out.join("")).toBe("From Cerebras.");
    expect(seen).toEqual(["groq:qwen/qwen3.8-27b", "cerebras:qwen-3.8-27b"]);
    expect(msg.model).toBe("cerebras:qwen-3.8-27b");
    expect(deps.logs).toContainEqual({ event: "ai_route_failed", detail: expect.objectContaining({ route: "groq:qwen/qwen3.8-27b", kind: "rate", limit: "tokens" }) });
    const answer = deps.logs.find((l) => l.event === "ai_answer")!;
    expect(answer.detail).toMatchObject({ route: "cerebras:qwen-3.8-27b", after: 1, maxTokens: 600 });
    expect(answer.detail!.estPromptTokens).toBe(Math.round((answer.detail!.promptChars as number) / 4));
  });

  it("says which routes were tried when every route is limited", async () => {
    const deps = chainDeps(async () => new Response("{}", { status: 429, headers: { "retry-after": "30" } }));
    await expect(new AiChain(deps).stream(ROUTES)(params(), () => undefined, new AbortController().signal)).rejects.toBeInstanceOf(AiUnavailable);
    expect(deps.logs.at(-1)).toMatchObject({ event: "ai_all_failed", detail: { tried: 3 } });
  });
});

// ---- Fewer tokens per turn --------------------------------------------------------

describe("only the tools a turn needs", () => {
  it("sends check_working alone for plain maths, and the right tool when the words call for it", () => {
    expect([...pickTools("I got x equals 3", "")]).toEqual([]);
    expect(pickTools("can you call me back tomorrow at 4", "").has("book_callback")).toBe(true);
    expect(pickTools("yes please", "Want me to hang up and call you back in 4 minutes to mark them?").has("set_timer")).toBe(true);
    expect(pickTools("yes", "Shall I text them to this phone?").has("practice_questions")).toBe(true);
    expect(pickTools("switch to isiZulu", "").has("switch_language")).toBe(true);
  });

  it("makes a plain maths request much smaller than one with every tool", () => {
    const msgs: MessageParam[] = [{ role: "user", content: [{ type: "text", text: "I got x equals 3" }] }];
    const all = JSON.stringify(buildParams(SETTINGS, msgs, true)).length;
    const one = JSON.stringify(buildParams(SETTINGS, msgs, true, null, new Set())).length;
    expect(one).toBeLessThan(all - 4000);
    expect(buildParams(SETTINGS, msgs, true, null, new Set()).tools!.map((t) => (t as { name: string }).name)).toEqual(["check_working"]);
  });

  it("finds the newest thing Kopallo said", () => {
    expect(
      lastAssistantText([
        { role: "assistant", content: [{ type: "text", text: "old" }] },
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "text", text: "new" }] },
      ]),
    ).toBe("new");
  });

  it("logs one turn_summary with the route, the tools offered and called, and no words unless LOG_SPEECH is on", async () => {
    const t = await onCall([text("Nice, check it by putting 3 back in.")]);
    await say(t, "I got x equals 3");
    const s = t.logs.find((l) => l.event === "turn_summary")!;
    expect(s.detail).toMatchObject({ outcome: "answered", toolsOffered: ["check_working"], toolsCalled: [], historyStored: 0 });
    expect(s.detail).not.toHaveProperty("heard");

    const t2 = await onCall([text("Nice.")]);
    t2.ctx.turn.settings.logSpeech = true;
    await say(t2, "I got x equals 3");
    const s2 = t2.logs.find((l) => l.event === "turn_summary")!;
    expect(s2.detail).toMatchObject({ heard: "I got x equals 3", said: "Nice." });
  });
});

// ---- Busy AI ------------------------------------------------------------------

function busyStream(after: Scripted[] = [], calls: MessageCreateParamsNonStreaming[] = []) {
  let first = true;
  const rest = scriptedStream(after, calls);
  return async (p: MessageCreateParamsNonStreaming, onText: (d: string) => void, signal: AbortSignal) => {
    if (first) {
      first = false;
      throw new AiUnavailable();
    }
    return rest(p, onText, signal);
  };
}

describe("when every AI is busy", () => {
  it("says it needs a few seconds, keeps the learner's words, and answers them without asking again", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = makeContext({ cfg: liveConfig(), now: () => T0, stream: busyStream([text("Yes, x equals 3 is right.")], calls) });
    t.ctx.turn.sleep = async () => {};
    await t.store.createCall("c1", T0);
    await ws(t, setupFrame());
    t.sent.length = 0;

    await say(t, "I got x equals 3");
    expect(said(t)).toBe(BUSY_DEFAULT);
    expect(said(t)).not.toContain("say that again");
    const call = (await t.store.getCall("c1"))!;
    expect(call.carry.startsWith(BUSY_CARRY_HEAD)).toBe(true);
    expect(call.carry).toContain("I got x equals 3");
    expect(call.history).toHaveLength(0);
    const job = t.jobs.find((j) => j.kind === "quiet" && j.why === "busy");
    expect(job).toBeDefined();

    // The wait runs, and the kept words are answered.
    t.sent.length = 0;
    expect(await runQuiet(t.ctx, job as never)).toBe("answered");
    expect(said(t)).toBe("Yes, x equals 3 is right.");
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain("I got x equals 3");
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain("don't ask them to say it again");
  });

  it("says the busy line in the call's language", async () => {
    expect(BUSY_WORDS["zu-ZA"]).toMatch(/^Uxolo/);
    expect(BUSY_WORDS["af-ZA"]).toMatch(/^Jammer/);
  });

  it("doesn't answer the kept words twice when the learner speaks first", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0, stream: busyStream([text("Both answered.")]) });
    t.ctx.turn.sleep = async () => {};
    await t.store.createCall("c1", T0);
    await ws(t, setupFrame());
    await say(t, "I got x equals 3");
    const job = t.jobs.find((j) => j.kind === "quiet" && j.why === "busy")!;
    await say(t, "and is the second one 5");
    expect(await runQuiet(t.ctx, job as never)).toBe("spoke");
  });
});

// ---- Goodbye, time and practice in code -------------------------------------------

describe("reading what the learner asks for", () => {
  it("reads asks for time", () => {
    expect(readTimeAsk("give me 5 minutes")).toEqual({ seconds: 300, callBack: false, justThinking: false });
    expect(readTimeAsk("Give me two minutes to work on it")).toEqual({ seconds: 120, callBack: false, justThinking: false });
    expect(readTimeAsk("call me back in ten minutes")).toEqual({ seconds: 600, callBack: true, justThinking: false });
    expect(readTimeAsk("give me time to work on the question")).toEqual({ seconds: null, callBack: false, justThinking: false });
    expect(readTimeAsk("let me think")).toEqual({ seconds: null, callBack: false, justThinking: true });
    expect(readTimeAsk("give me 30 seconds")).toEqual({ seconds: 30, callBack: false, justThinking: false });
    expect(readTimeAsk("ngipha imizuzu engu-5")?.seconds).toBe(300);
    // Not asks for time.
    expect(readTimeAsk("how many seconds are in 5 minutes?")).toBeNull();
    expect(readTimeAsk("call me back tomorrow at 4")).toBeNull();
    expect(readTimeAsk("give me 5 questions")).toBeNull();
    expect(readTimeAsk("a train takes 5 minutes")).toBeNull();
  });

  it("reads asks for practice", () => {
    expect(readPracticeAsk("give me 10 questions about solve for x")).toEqual({ count: 10, topic: "linear" });
    expect(readPracticeAsk("can I have five practice questions on factorising")).toEqual({ count: 5, topic: "factorise" });
    expect(readPracticeAsk("give me some quadratic equations questions")).toEqual({ count: 5, topic: "quadratic" });
    expect(readPracticeAsk("give me 3 questions on trig")).toEqual({ count: 3, topic: null });
    expect(readPracticeAsk("give me 40 questions on equations")!.count).toBe(10);
    expect(readPracticeAsk("how do I do question 3")).toBeNull();
  });

  it("reads a yes or no to an offer", () => {
    for (const y of ["yes", "yes please", "okay", "yebo", "ja", "sure, text them"]) expect(yesOrNo(y)).toBe("yes");
    for (const n of ["no", "no thanks", "cha", "nee", "read them out", "can you read them aloud"]) expect(yesOrNo(n)).toBe("no");
    for (const x of ["what is 2 plus 2?", "x equals 4 I think so maybe or not sure at all"]) expect(yesOrNo(x)).toBeNull();
  });

  it("makes different questions with answers the maths checker confirms", () => {
    for (const topic of ["linear", "factorise", "quadratic"] as const) {
      const qs = makeQuestions(topic, 10);
      expect(qs).toHaveLength(10);
      expect(new Set(qs.map((q) => q.question)).size).toBe(10);
      expect(checkSet(qs).kept).toHaveLength(10);
    }
  });
});

describe("goodbye without the AI", () => {
  it("says a fixed goodbye and hangs up, even as the first thing said and with no AI", async () => {
    const t = await onCall([]);
    await say(t, "okay bye");
    expect(said(t)).toBe(GOODBYE_LINES.en);
    expect(JSON.parse(ended(t)!.handoffData!)).toEqual({ reason: END_GOODBYE });
    expect(t.logs.some((l) => l.event === "call_goodbye_end")).toBe(true);
  });

  it("says goodbye in isiZulu to sala kahle", async () => {
    const t = await onCall([]);
    await say(t, "sala kahle");
    expect(said(t)).toBe(GOODBYE_LINES.zu);
  });
});

describe("give me time, without the AI", () => {
  it("offers to hang up and call back, books it on yes, and hangs up", async () => {
    const t = await onCall([]);
    await say(t, "give me 5 minutes to work on it");
    expect(said(t)).toContain("call you back in 5 minutes");
    expect(await t.store.getRecord(offerKey("c1"), Math.floor(T0 / 1000))).toMatchObject({ kind: "checkback", minutes: 5 });
    t.sent.length = 0;
    await say(t, "yes please");
    expect(said(t)).toBe("Okay, I'll hang up now and call you back in 5 minutes to check your answers. Good luck!");
    expect(t.portLog.schedules.size).toBe(1);
    expect(ended(t)).toBeDefined();
    expect(await t.store.getRecord(checkHangKey("c1"), Math.floor(T0 / 1000))).toBeNull();
  });

  it("books straight away when they ask to be called back", async () => {
    const t = await onCall([]);
    await say(t, "call me back in ten minutes");
    expect(said(t)).toContain("call you back in 10 minutes");
    expect(t.portLog.schedules.size).toBe(1);
    expect(ended(t)).toBeDefined();
  });

  it("stays on the line quietly when they say no, or when the line can't call back", async () => {
    const t = await onCall([]);
    await say(t, "give me 3 minutes");
    t.sent.length = 0;
    await say(t, "no");
    expect(said(t)).toContain("I'll stay on the line quietly");
    expect(await t.store.getRecord(timerKey("c1"), Math.floor(T0 / 1000))).toMatchObject({ seconds: 180 });
    expect(t.portLog.schedules.size).toBe(0);

    const plain = await onCall([], testConfig());
    await say(plain, "give me 3 minutes");
    expect(said(plain)).toContain("Sure, take 3 minutes.");
    expect(plain.jobs.some((j) => j.kind === "timer")).toBe(true);
  });
});

describe("practice questions by text, without the AI", () => {
  it("makes ten checked questions, asks before texting, texts them, then offers to call back", async () => {
    const t = await onCall([]);
    await say(t, "give me 10 questions about solve for x");
    expect(said(t)).toContain("I've made 10 questions on solving for x");
    expect(said(t)).toContain("the number ending in 5 6 7");
    expect(t.portLog.texts).toHaveLength(0);
    t.sent.length = 0;

    await say(t, "yes");
    expect(t.portLog.texts).toHaveLength(1);
    expect(t.portLog.texts[0].to).toBe(LEARNER);
    expect(t.portLog.texts[0].body.split("\n").filter((l) => /^\d+\) Solve/.test(l))).toHaveLength(10);
    expect(t.portLog.texts[0].body).not.toContain("x = ");
    expect((await readSet(t.store, KEY, T0))!.texted).toBe(true);
    expect(said(t)).toContain("Sent!");
    expect(said(t)).toContain("call you back in 15 minutes");
    t.sent.length = 0;

    await say(t, "yebo");
    expect(t.portLog.schedules.size).toBe(1);
    expect(ended(t)).toBeDefined();
  });

  it("reads them out one at a time when the learner would rather hear them", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("Okay, question one.")], liveConfig(), calls);
    await say(t, "give me 5 questions on factorising");
    await say(t, "read them out");
    expect(t.portLog.texts).toHaveLength(0);
    const note = JSON.stringify(calls[0].messages);
    expect(note).toContain("Read them aloud one at a time");
    expect(note).toContain("Factorise");
  });

  it("asks the AI to use the practice tool for a topic Kopallo can't make itself", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("Sure.")], liveConfig(), calls);
    await say(t, "give me 6 questions on trig ratios");
    expect(JSON.stringify(calls[0].messages)).toContain("Never read out a list of more than 2 questions");
    expect(calls[0].tools!.map((x) => (x as { name: string }).name)).toContain("practice_questions");
  });
});

describe("isiZulu from fewer words", () => {
  it("knows more isiZulu words and verb forms", () => {
    expect(detectLanguage("ngicela usizo")).toBe("zu");
    expect(detectLanguage("siyabonga kakhulu")).toBe("zu");
    expect(detectLanguage("angiqondi lokho")).toBe("zu");
  });

  it("logs which language Twilio heard on each prompt", async () => {
    const t = await onCall([text("Sawubona!")]);
    await ws(t, { type: "prompt", voicePrompt: "sawubona", last: true, lang: "zu-ZA" });
    expect(t.logs).toContainEqual({ event: "prompt_lang", detail: { connectionId: "c1", lang: "zu-ZA", words: 1 } });
  });
});

describe("isiZulu goodbyes", () => {
  it("hears sobonana as a goodbye", async () => {
    const { isGoodbye } = await import("../src/features/goodbye");
    expect(isGoodbye("Sharp, sobonana")).toBe(true);
    expect(isGoodbye("sizobonana kusasa")).toBe(true);
    expect(isGoodbye("sobonana, but how do I do number 3?")).toBe(false);
  });
});

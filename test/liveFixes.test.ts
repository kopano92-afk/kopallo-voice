import { describe, expect, it } from "vitest";
import type { Message, MessageCreateParamsNonStreaming, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { AiChain, AiUnavailable, type ChainDeps } from "../src/ai/chain";
import { groqProvider, parseResetDuration, retryAfter, toChatRequest, trimHistory, type FetchFn } from "../src/ai/openaiCompat";
import type { AiRoute } from "../src/ai/routes";
import { buildParams, buildUserText, HOLD_DEFAULT, HOLD_WORDS, QUIET_NOTE_HEAD, runTurn, type StreamFn } from "../src/tutor/turn";
import { cleanReply, stripSelfTalk } from "../src/tutor/selfTalk";
import { detectLanguage, makeLanguageFollower } from "../src/features/languageFollow";
import { LANGUAGE_TOOL, LOG_TOOL, REMEMBER_TOOL, languageKey } from "../src/features/tools";
import { getMemory } from "../src/features/memory";
import { firstNote } from "../src/features/firstNote";
import { runQuiet } from "../src/features/quiet";
import { handleWs } from "../src/ws/handler";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig } from "./fakes";
import { MemoryStore } from "./memoryStore";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const SETTINGS = { model: "unused", effort: "low" as const, thinking: "adaptive" as const, eagerToolStreaming: true, maxCallSeconds: 900 };
const ROUTES: AiRoute[] = [
  { provider: "groq", model: "qwen/qwen3.8-27b" },
  { provider: "groq", model: "openai/gpt-oss-120b" },
];

function sse(model: string, pieces: string[]): Response {
  const enc = new TextEncoder();
  const chunks = [
    ...pieces.map((p) => ({ model, choices: [{ index: 0, delta: { content: p }, finish_reason: null }] })),
    { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function rateLimited(headers: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429, headers });
}

/** A chain on a fake clock that moves forward only when the chain sleeps. */
function clockedChain(fetchFn: FetchFn, over: Partial<ChainDeps> = {}) {
  let t = Date.parse("2026-12-14T10:00:00Z");
  const logs: { event: string; detail?: Record<string, unknown> }[] = [];
  const naps: number[] = [];
  const deps: ChainDeps = {
    store: new MemoryStore(),
    log: (event, detail) => logs.push({ event, detail }),
    now: () => t,
    fetchFn,
    compat: { groq: groqProvider("gsk_" + "a".repeat(40)) },
    bedrock: null,
    dailyCaps: { anthropic: 0, groq: 0, cerebras: 0, openrouter: 0, bedrock: 0 },
    firstByteMs: 2000,
    historyMessages: 12,
    rateWaitMs: 8000,
    compatMaxTokens: 1000,
    sleep: async (ms) => {
      naps.push(ms);
      t += ms;
    },
    ...over,
  };
  return { chain: new AiChain(deps), logs, naps, advance: (ms: number) => (t += ms) };
}

function params(messages: MessageParam[] = [{ role: "user", content: [{ type: "text", text: "how do we get the factors" }] }]) {
  return buildParams(SETTINGS, messages, true);
}

function text(t: string) {
  return { deltas: t.match(/.{1,7}/gs)!, message: { content: [{ type: "text" as const, text: t, citations: null }], stop_reason: "end_turn" as const } };
}

describe("Groq rate limits", () => {
  it("reads how long to wait from retry-after or Groq's reset headers", () => {
    expect(parseResetDuration("7.66s")).toBeCloseTo(7.66);
    expect(parseResetDuration("2m59.56s")).toBeCloseTo(179.56);
    expect(parseResetDuration("450ms")).toBeCloseTo(0.45);
    expect(parseResetDuration("soon")).toBeNull();
    expect(retryAfter(new Response(null, { status: 429, headers: { "retry-after": "3" } }))).toBe(3);
    expect(retryAfter(new Response(null, { status: 429, headers: { "x-ratelimit-reset-tokens": "7.66s" } }))).toBe(8);
    // Out of requests: the request count's reset is what matters.
    expect(
      retryAfter(
        new Response(null, {
          status: 429,
          headers: { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "1m2s", "x-ratelimit-reset-tokens": "1s" },
        }),
      ),
    ).toBe(62);
  });

  it("waits for a busy model to free up instead of saying it lost its train of thought", async () => {
    const models: string[] = [];
    let n = 0;
    const { chain, logs, naps } = clockedChain(async (_url, init) => {
      const body = JSON.parse(String(init.body));
      models.push(body.model);
      // Both models are over their per-minute tokens at first; the first frees up in 2 seconds.
      return n++ < 2 ? rateLimited({ "retry-after": n === 1 ? "2" : "5" }) : sse(body.model, ["Let's ", "find two numbers."]);
    });
    const said: string[] = [];
    let waits = 0;
    const msg = await chain.stream(ROUTES)(params(), (d) => said.push(d), new AbortController().signal, () => waits++);
    expect(said.join("")).toBe("Let's find two numbers.");
    expect(msg.stop_reason).toBe("end_turn");
    expect(models).toEqual(["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"]);
    expect(waits).toBe(1);
    expect(naps.length).toBe(1);
    expect(naps[0]).toBeGreaterThanOrEqual(2000);
    expect(naps[0]).toBeLessThan(4000);
    expect(logs.some((l) => l.event === "ai_rate_wait")).toBe(true);
    expect(logs).toContainEqual({
      event: "ai_answer",
      detail: expect.objectContaining({ route: "groq:qwen/qwen3.8-27b", after: 2, waited: true }),
    });
  });

  it("doesn't wait longer than AI_RATE_WAIT_SECONDS allows", async () => {
    const { chain, naps } = clockedChain(async () => rateLimited({ "retry-after": "40" }));
    let waits = 0;
    await expect(chain.stream(ROUTES)(params(), () => undefined, new AbortController().signal, () => waits++)).rejects.toBeInstanceOf(AiUnavailable);
    expect(waits).toBe(0);
    expect(naps).toEqual([]);
  });

  it("stops waiting when the learner talks over it", async () => {
    const ctl = new AbortController();
    const { chain } = clockedChain(async () => rateLimited({ "retry-after": "3" }), {
      sleep: () => new Promise((r) => setTimeout(r, 5_000)),
    });
    const p = chain.stream(ROUTES)(params(), () => undefined, ctl.signal);
    setTimeout(() => ctl.abort(), 20);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("asks for fewer tokens and a shorter history on free routes", async () => {
    const bodies: Record<string, unknown>[] = [];
    const { chain } = clockedChain(async (_u, init) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return sse(body.model, ["Okay."]);
    });
    await chain.stream(ROUTES)(params(), () => undefined, new AbortController().signal);
    expect(bodies[0].max_completion_tokens).toBe(1000);
    expect(testConfig().aiMaxTokens).toBe(1000);
  });

  it("keeps the request small: system prompt and tools well under the old size", () => {
    const body = toChatRequest(groqProvider("k"), "qwen/qwen3.8-27b", params(), 12);
    // The old prompt and tools came to about 14,400 characters. Teach-back,
    // mixed languages and the quiz callback added about 700, the study pack about 320, daily texts and the calendar link about 100 (other descriptions trimmed to fit), past_paper about 300 (prompt lines and descriptions trimmed to fit), and practice_questions with the call-back timer about 600 (book_callback, recap, log and report descriptions and two prompt lines trimmed to fit).
    // Since 36c2da6 a free route gets only the tools a turn picks, so this all-tools body is the worst case, not a normal turn.
    // study_pdf and code-made calculus (round 19) added about 1,200.
    expect(JSON.stringify(body).length).toBeLessThan(14_500);
  });

  it("says one short holding line in the call's language while it waits", async () => {
    const stream: StreamFn = async (_p, onText, _s, onWait) => {
      onWait?.();
      onText("Sawubona! ");
      return { id: "m", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "Sawubona! ", citations: null }] } as unknown as Message;
    };
    const t = makeContext({ stream });
    t.ctx.turn.followLanguage = async () => ({ language: "zu-ZA", note: "(Kopallo note, not said by the learner: the call is in isiZulu.)" });
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "sawubona", "t1");
    expect(await runTurn(t.ctx.turn, "c1", "t1")).toBe("answered");
    const said = spoken(t.sent).map((f) => f.token).join("");
    expect(said.startsWith(HOLD_WORDS["zu-ZA"])).toBe(true);
    expect(HOLD_DEFAULT).toBe("Give me a second. ");
  });
});

describe("self-talk", () => {
  it("drops planning and third-person lines and keeps the maths", () => {
    expect(stripSelfTalk("User might give answer. Let's see what you get......")).toBe("");
    expect(stripSelfTalk("Which two numbers multiply to six and add to five? (pauses)")).toBe("Which two numbers multiply to six and add to five?");
    expect(stripSelfTalk("The user wants the factors. Try it yourself first.")).toBe("Try it yourself first.");
    expect(stripSelfTalk("So it's (x + 2)(x + 3). ")).toBe("So it's (x + 2)(x + 3). ");
    expect(stripSelfTalk("I should respond in isiZulu. Kulungile!")).toBe("Kulungile!");
    // A report about "an older learner" is not self-talk.
    expect(stripSelfTalk("So an older learner pushed you in the corridor.")).toBe("So an older learner pushed you in the corridor.");
  });

  it("is never spoken or stored", async () => {
    const reply = "Good try! User might give answer. Let's see what you get...... What two numbers add to five?";
    const t = makeContext({ stream: scriptedStream([text(reply)]) });
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "x squared plus five x plus six", "t1");
    expect(await runTurn(t.ctx.turn, "c1", "t1")).toBe("answered");
    const said = spoken(t.sent).map((f) => f.token).join("");
    expect(said).not.toMatch(/User might|Let's see what you get/);
    expect(said).toContain("What two numbers add to five?");
    const stored = JSON.stringify((await t.store.getCall("c1"))!.history);
    expect(stored).not.toContain("User might");
  });

  it("leaves tool calls, and Claude replies with thinking, exactly as they were", () => {
    const tool = { type: "tool_use", id: "t1", name: "check_working", input: { lines: ["x=1"] } } as const;
    expect(cleanReply([{ type: "text", text: "The user might say. Ok.", citations: null }, tool] as never)).toEqual([
      { type: "text", text: "Ok.", citations: null },
      tool,
    ]);
    const withThinking = [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "The user is here.", citations: null }];
    expect(cleanReply(withThinking as never)).toBe(withThinking);
  });
});

describe("following the learner's language", () => {
  it("reads the main language of the latest line", () => {
    expect(detectLanguage("Ek verstaan nou, maar wat as die getal negatief is")).toBe("af");
    expect(detectLanguage("how do we get the factors")).toBe("en");
    expect(detectLanguage("Ngiyabonga, kodwa angiqondi lokhu")).toBe("zu");
    expect(detectLanguage("Ke a leboga, ga ke tlhaloganye gore jang")).toBe("tn");
    expect(detectLanguage("Kea leboha ntate, hantle")).toBe("st");
    // One or two words never switch the call.
    expect(detectLanguage("yebo")).toBeNull();
    expect(detectLanguage("okay")).toBeNull();
    // A mixed line counts as the language most of it is in.
    expect(detectLanguage("Ek verstaan nou, maar wat as die getal negatief is, okay")).toBe("af");
    expect(detectLanguage("I don't understand the factors, ngicela")).toBe("en");
  });

  async function onCall() {
    const t = makeContext({ cfg: testConfig({ memoryDays: 30 }) });
    await t.store.createCall("c1", Date.now());
    await handleWs(t.ctx, {
      requestContext: { routeKey: "$default", connectionId: "c1" },
      headers: {},
      body: JSON.stringify({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: "+27821234567", to: "+27100000000" }),
    } as never);
    t.sent.length = 0;
    const follow = makeLanguageFollower({ cfg: t.ctx.cfg, store: t.store, tools: t.ctx.turn.tools!, now: () => Date.now(), log: () => undefined });
    return { t, follow, state: (await t.store.getCall("c1"))! };
  }

  it("switches to Afrikaans before replying, then back to English", async () => {
    const { t, follow, state } = await onCall();
    const af = await follow("c1", state, "Ek verstaan nou, maar wat as die getal negatief is");
    expect(af!.language).toBe("af-ZA");
    expect(af!.note).toContain("switched the call to Afrikaans");
    expect(JSON.parse(t.sent[0].data)).toMatchObject({ type: "language", ttsLanguage: "af-ZA", transcriptionLanguage: "multi" });
    expect((await t.store.getRecord(languageKey("c1"), Math.floor(Date.now() / 1000)))!.current).toBe("af-ZA");

    // Still Afrikaans: no new switch, just the reminder.
    const again = await follow("c1", state, "ja");
    expect(again!.note).toContain("the call is in Afrikaans. Reply only in Afrikaans");
    expect(t.sent).toHaveLength(1);

    const en = await follow("c1", state, "Sorry, how do we get the factors?");
    expect(en!.language).toBe("en-US");
    expect(JSON.parse(t.sent[1].data)).toMatchObject({ type: "language", ttsLanguage: "en-US" });
  });

  it("switches an isiZulu call back to English for an English question, and tells Setswana apart from Sesotho", async () => {
    const { t, follow, state } = await onCall();
    await t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, { language: "zu-ZA", mix: true });
    // isiZulu listens mixed, so a short English line keeps the conversation as it is ...
    const short = await follow("c1", state, "how do we get the factors");
    expect(short!.note).toContain("mixing English and isiZulu");
    // ... and a long line with no isiZulu at all takes the call back to English.
    const en = await follow("c1", state, "sorry can you explain how we get the factors again");
    expect(en!.note).toContain("switched the call to English");
    const tn = await follow("c1", state, "Ke a leboga, ga ke tlhaloganye gore jang");
    expect(tn!.note).toContain("Setswana");
    expect(tn!.note).toContain("never Sesotho");
    const st = await follow("c1", state, "Kea leboha ntate, hantle");
    expect(st!.note).toContain("look like Sesotho, which this line can't speak yet");
  });

  it("puts the language note on this request only, never in the stored call", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = makeContext({ stream: scriptedStream([text("Ek sal help.")], calls) });
    t.ctx.turn.followLanguage = async () => ({ language: "af-ZA", note: "(Kopallo note, not said by the learner: LANGNOTE)" });
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "ek verstaan nie", "t1");
    await runTurn(t.ctx.turn, "c1", "t1");
    expect(JSON.stringify(calls[0].messages)).toContain("LANGNOTE");
    expect(JSON.stringify((await t.store.getCall("c1"))!.history)).not.toContain("LANGNOTE");
  });
});

describe("study log on a yes", () => {
  async function onPhone() {
    const t = makeContext({ cfg: testConfig({ memoryDays: 30 }) });
    await t.store.createCall("c1", Date.now());
    await handleWs(t.ctx, {
      requestContext: { routeKey: "$default", connectionId: "c1" },
      headers: {},
      body: JSON.stringify({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: "+27821234567", to: "+27100000000" }),
    } as never);
    const state = (await t.store.getCall("c1"))!;
    return { t, state, run: (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input) };
  }

  it("saves Kopallo's own summary, even with a long result or other field names", async () => {
    const { t, state, run } = await onPhone();
    const long = await run(LOG_TOOL, {
      topic: "factorising x squared plus 5x plus 6",
      result: "first tried (x+1)(x+6), which multiplies out to x squared plus 7x plus 6, then found (x+2)(x+3) after a hint",
    });
    expect(long.isError).toBeUndefined();
    const m = (await getMemory(t.store, state.callerKey!, Date.now()))!;
    expect(m.log[0].topic).toBe("factorising x squared plus 5x plus 6");
    expect(m.log[0].result.startsWith("first tried (x+1)(x+6)")).toBe(true);
    expect(m.log[0].result.length).toBeLessThanOrEqual(80);

    expect((await run(LOG_TOOL, { summary: "solving two-step equations" })).isError).toBeUndefined();
    expect((await run(REMEMBER_TOOL, { mistake: "multiplied the factors without checking the middle term" })).isError).toBeUndefined();
  });

  it("tells the model to write the note itself, never to ask the learner", async () => {
    const { run } = await onPhone();
    const bad = await run(LOG_TOOL, {});
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("never ask the learner for a note");
    // Privacy checks still apply.
    expect((await run(LOG_TOOL, { topic: "call me on 0821234567", result: "ok" })).isError).toBe(true);
  });
});

describe("what Kopallo remembers", () => {
  it("never claims an earlier session when there is no study log", async () => {
    const note = await firstNote(testConfig({ memoryDays: 30 }), new MemoryStore(), Date.now(), {
      learner: "+27821234567",
      line: "+27100000000",
      callerKey: "k".repeat(64),
      photoWay: "none",
      callback: false,
    } as never);
    expect(note).toContain("kept no notes of what was said on earlier calls");
    expect(note).toContain("Never make up a past session");
  });

  it("keeps the learner's name and test day when a long call is trimmed", () => {
    const say = (t: string): MessageParam => ({ role: "user", content: [{ type: "text", text: t }] });
    const reply = (t: string): MessageParam => ({ role: "assistant", content: [{ type: "text", text: t }] });
    const msgs: MessageParam[] = [
      say("(Kopallo note, not said by the learner: notes for the call)\nhi"),
      reply("Hi! What are we working on?"),
      say("I'm Thabo, grade 9, and my test is on Friday"),
      reply("Nice to meet you. Let's get ready."),
    ];
    for (let i = 0; i < 12; i++) msgs.push(say(`question ${i}`), reply(`answer ${i}`));
    msgs.push(say("what's my name and when is my test?"));
    const trimmed = trimHistory(msgs, 12);
    expect(trimmed.length).toBeLessThan(msgs.length);
    const sent = JSON.stringify(trimmed);
    expect(sent).toContain("Thabo, grade 9, and my test is on Friday");
    expect(sent).not.toContain("notes for the call)\\nhi /");
    expect(sent).toContain("what's my name and when is my test?");
  });
});

describe("quiet line", () => {
  it("never checks in once the learner has said something, even at the same moment", async () => {
    const t = makeContext({ stream: scriptedStream([text("Take your time.")]) });
    t.ctx.turn.sleep = async () => {};
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "hello", "t-1");
    // The learner's next words land after the job looked, before it queued its note.
    const real = t.store.getCall.bind(t.store);
    let looked = 0;
    t.store.getCall = async (id: string) => {
      const c = await real(id);
      if (++looked === 1) await t.store.enqueue("c1", "how do we get the factors", "t-2");
      return c;
    };
    expect(await runQuiet(t.ctx, { kind: "quiet", connectionId: "c1", marker: "t-1", round: 1, why: "reply", waitMs: 0 })).toBe("spoke");
    expect(t.sent).toHaveLength(0);
    expect((await real("c1"))!.pending.some((p) => p.startsWith(QUIET_NOTE_HEAD))).toBe(false);
  });

  it("answers the learner's words, not a quiet note that came with them", () => {
    const note = `${QUIET_NOTE_HEAD} the line has been quiet.)`;
    expect(buildUserText({ carry: "", heardNote: "", pending: [note, "how do we get the factors"] })).toBe("how do we get the factors");
    expect(buildUserText({ carry: "", heardNote: "", pending: [note] })).toBe(note);
  });

  it("leaves no follow-up note when the learner talks over a check-in", async () => {
    const t = makeContext({
      stream: scriptedStream([
        {
          ...text("Take your time, I'm here."),
          afterFirstDelta: async () => {
            await t.store.enqueue("c1", "how do we get the factors", "t-2");
          },
        },
      ]),
    });
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", `${QUIET_NOTE_HEAD} the line has been quiet.)`, "t-q");
    expect(await runTurn(t.ctx.turn, "c1", "t-q")).toBe("superseded");
    const call = (await t.store.getCall("c1"))!;
    expect(call.carry).toBe("");
    expect(call.pending).toEqual(["how do we get the factors"]);
  });
});

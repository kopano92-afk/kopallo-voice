import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { handleWs } from "../src/ws/handler";
import { aiSaidBye, isGoodbye, saidLeavingWord } from "../src/features/goodbye";
import { firstNote, sentBefore } from "../src/features/firstNote";
import { createPlanLink } from "../src/features/planPage";
import { saveSet } from "../src/features/practice";
import { addLogEntry } from "../src/features/memory";
import { callerKey } from "../src/callerKey";
import { MemoryStore } from "./memoryStore";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";

// Kop's live call on 6e8554f (built 2026-12-17T15:49Z). Twilio heard, in turn:
//   "I go."  "I got a code."  "I have to go. I have to go. I gotta go."
// The last line went to the AI (12 words, over the old 10-word goodbye limit),
// and the AI's goodbye ("No problem, you can go... call back whenever you're
// ready. Good luck with...") had no "bye" in it, so nothing hung up.
// Kop also asked what they had talked about before, and Kopallo didn't know.

const KOP = "+27821234567";
const US = "+12723980306";
const inbound = { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: KOP, to: US };
const ws = (t: ReturnType<typeof makeContext>, body: unknown) =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(body) } as never);
const has = (t: ReturnType<typeof makeContext>, name: string) => t.logs.some((l) => l.event === name);
const detail = (t: ReturnType<typeof makeContext>, name: string) => t.logs.filter((l) => l.event === name).map((l) => l.detail ?? {});
const ended = (t: ReturnType<typeof makeContext>) => spoken(t.sent).some((f) => f.type === "end");

function text(t: string): Scripted {
  return { deltas: [t], message: { content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn" } };
}

async function onCall(replies: Scripted[] = [], calls: MessageCreateParamsNonStreaming[] = [], setup: unknown = inbound, memoryDays = 0) {
  const t = makeContext({ stream: scriptedStream(replies, calls), cfg: testConfig({ memoryDays }) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", Date.now());
  await ws(t, setup);
  t.sent.length = 0;
  return t;
}

const AI_GOODBYE =
  "No problem, you can go. We didn't get to the problem today, but you can call back whenever you're ready. Good luck with your maths!";

describe("the real heard lines from the 6e8554f call", () => {
  it("hangs up in code on 'I have to go. I have to go. I gotta go.', with no AI turn", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("This should not be asked for.")], calls);
    await ws(t, { type: "prompt", voicePrompt: "I have to go. I have to go. I gotta go.", last: true });
    expect(calls).toHaveLength(0);
    for (const step of ["goodbye_heard", "goodbye_said", "goodbye_wait", "hangup_sent", "call_goodbye_end"]) expect(has(t, step), step).toBe(true);
    expect(ended(t)).toBe(true);
    expect(detail(t, "flow_done")[0]).toMatchObject({ kind: "spoken", then: "goodbye" });
  });

  it("doesn't hang up on 'I go.' when the AI answers with a question, and logs it", async () => {
    const t = await onCall([text("Okay, you're going. Do you want to tell me the question you're working on, or what the 8, 8, 8 is about?")]);
    await ws(t, { type: "prompt", voicePrompt: "I go.", last: true });
    expect(ended(t)).toBe(false);
    expect(detail(t, "ai_bye_missed")[0]).toMatchObject({ asked: true });
  });

  it("doesn't hang up on 'I got a code.'", async () => {
    const t = await onCall([text("A code, nice. Is it a maths problem you're working on?")]);
    await ws(t, { type: "prompt", voicePrompt: "I got a code.", last: true });
    expect(ended(t)).toBe(false);
    expect(has(t, "ai_said_bye")).toBe(false);
  });

  it("hangs up when the code misses the goodbye and the AI says the call's 'you can go' goodbye", async () => {
    // "Kopallo I gotta go eat" opens with a word the goodbye check doesn't expect, so the AI answers it.
    const t = await onCall([text(AI_GOODBYE)]);
    await ws(t, { type: "prompt", voicePrompt: "Kopallo I gotta go eat, my food is getting cold.", last: true });
    expect(has(t, "goodbye_said")).toBe(false);
    expect(has(t, "ai_said_bye")).toBe(true);
    expect(ended(t)).toBe(true);
  });
});

describe("goodbye lines that are long or said more than once", () => {
  it.each([
    "I have to go. I have to go. I gotta go.",
    "Sorry. Okay. I have to go. I gotta go now, bye.",
    "Okay bye bye bye. Thank you so much Kopallo, bye.",
    "I need to go now. I need to go now. Bye.",
  ])("counts %j", (line) => expect(isGoodbye(line)).toBe(true));

  it.each([
    "I have to go to the shops and then I'll do number three when I'm back",
    "I have to go. I have to go. But what is the answer to number two?",
    "Okay so first I did the chain rule and then I took the derivative of the inside and I got six x plus four and then I simplified it all the way down, bye",
    "Bye the way the derivative of x squared is two x, right, and the next one is three x squared",
  ])("doesn't count %j", (line) => expect(isGoodbye(line)).toBe(false));
});

describe("reading the AI's goodbye", () => {
  it("knows the call's real AI goodbye", () => expect(aiSaidBye(AI_GOODBYE)).toBe(true));
  it("knows a cut-off one", () => expect(aiSaidBye("No problem, you can go. Good luck with…")).toBe(true));
  it("isn't fooled by luck in a lesson that asks something", () =>
    expect(aiSaidBye("Good luck, take your time on question 2. What did you get?")).toBe(false));
  it("hears leaving words, but not 'going to try'", () => {
    expect(saidLeavingWord("I have to go. I have to go. I gotta go.")).toBe(true);
    expect(saidLeavingWord("I go.")).toBe(true);
    expect(saidLeavingWord("I'm going to try question 2")).toBe(false);
    expect(saidLeavingWord("I go to step two and then factorise")).toBe(false);
  });
});

describe("what Kopallo recalls from earlier calls", () => {
  const ourLine = US;
  const outbound = { ...inbound, direction: "outbound-api", from: US, to: KOP, customParameters: { kopalloKind: "outbound-try" } };

  it("finds the study log under the learner's number on an outbound call", async () => {
    const t0 = makeContext({ cfg: testConfig({ memoryDays: 30 }) });
    const key = callerKey(t0.ctx.cfg.callerHashSecret, KOP);
    const t = await onCall([], [], outbound, 30);
    await addLogEntry(t.ctx.cfg, t.store, key, "derivatives", "got the power rule", Date.now(), "Africa/Johannesburg");
    // A fresh call on the same store reads it.
    await t.store.createCall("c1", Date.now());
    await ws(t, outbound);
    const call = await t.store.getCall("c1");
    expect(call?.callerKey).toBe(key);
    expect(call?.carry).toContain("derivatives");
    expect(detail(t, "memory_loaded").pop()).toMatchObject({ studyLog: 1 });
  });

  it("tells the AI what it texted before when there is no study log", async () => {
    const cfg = testConfig({ memoryDays: 30 });
    const store = new MemoryStore();
    const now = Date.now();
    const key = callerKey(cfg.callerHashSecret, KOP);
    await createPlanLink({ cfg, store, now: () => now, log: () => undefined }, {
      callerKey: key,
      zone: "Africa/Johannesburg",
      events: [{ at: now + 86_400_000, title: "Calculus: derivatives", detail: "Practise 5 questions" }],
    });
    await saveSet(store, key, { id: "s1", topic: "solve for x", items: [{ question: "2x = 6", answer: "3" }], at: now, texted: true });
    const logs: { event: string; detail?: Record<string, unknown> }[] = [];
    const note = await firstNote(
      cfg,
      store,
      now,
      { learner: KOP, line: ourLine, callerKey: key, photoWay: "none", callback: false } as never,
      (event, d) => logs.push({ event, detail: d }),
    );
    expect(note).toContain("On earlier calls Kopallo texted them");
    expect(note).toContain('"Calculus: derivatives"');
    expect(note).toContain('1 practice question on "solve for x"');
    expect(note).toContain("want me to keep a study log");
    expect(logs.find((l) => l.event === "memory_loaded")?.detail).toMatchObject({ studyLog: null, sentBefore: 2 });
  });

  it("leaves out practice questions that were never texted", async () => {
    const cfg = testConfig({ memoryDays: 30 });
    const store = new MemoryStore();
    const now = Date.now();
    await saveSet(store, "k1", { id: "s1", topic: "solve for x", items: [{ question: "2x = 6", answer: "3" }], at: now, texted: false });
    expect(await sentBefore(cfg, store, now, "k1", "Africa/Johannesburg")).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { handleWs } from "../src/ws/handler";
import { readTestAsk } from "../src/features/testDay";
import { looksUnfinished } from "../src/features/unfinished";
import { factsKey, gradeIn, mergeFacts } from "../src/tutor/callFacts";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";

/** Live test 9 (17 Dec 2026): grade and test day not kept, every turn logged "superseded", a 2.1 s tool turn. */

const LINE = "+12723980306";
const LEARNER = "+27821234567";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);
const TODAY = "2027-01-20";

function text(t: string): Scripted {
  return { deltas: t.match(/.{1,7}/gs)!, message: { content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn" } };
}

const setupFrame = { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: LINE };
const ws = (t: ReturnType<typeof makeContext>, body: unknown) =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(body) } as never);
const said = (t: ReturnType<typeof makeContext>) =>
  spoken(t.sent)
    .filter((f) => f.type === "text")
    .map((f) => f.token)
    .join("");
const events = (t: ReturnType<typeof makeContext>, name: string) => t.logs.filter((l) => l.event === name).map((l) => l.detail ?? {});

function liveConfig() {
  return testConfig({
    publicBaseUrl: "https://abc123.lambda-url.us-east-1.on.aws",
    callbackLines: [LINE],
    schedulerRoleArn: "arn:aws:iam::123456789012:role/kopallo-scheduler",
    callbackTargetArn: "arn:aws:lambda:us-east-1:123456789012:function:kopallo-voice",
    photoTextNumbers: [],
    memoryDays: 30,
    recapFrom: LINE,
  });
}

async function onCall(replies: Scripted[] = [], calls: MessageCreateParamsNonStreaming[] = []) {
  const t = makeContext({ cfg: liveConfig(), now: () => T0, stream: scriptedStream(replies, calls) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", T0);
  await ws(t, setupFrame);
  t.sent.length = 0;
  return t;
}

describe("keeping the grade and test day however they're said", () => {
  it("reads the grade from the ways learners say it", () => {
    expect(gradeIn("Grade 12.")).toBe(12);
    expect(gradeIn("In grade twelve, yeah.")).toBe(12);
    expect(gradeIn("I'm a grade 12 learner.")).toBe(12);
    expect(gradeIn("I'm in 12th grade")).toBe(12);
    expect(gradeIn("I'm in twelfth grade")).toBe(12);
    expect(gradeIn("I'm in matric.")).toBe(12);
    expect(gradeIn("Hi, my name's Kop, I'm in grade 12.")).toBe(12);
    // About the work, not the learner.
    expect(gradeIn("This is a grade 10 question")).toBeUndefined();
    expect(gradeIn("can we do a grade 11 problem")).toBeUndefined();
  });

  it("reads a test day from more ways of saying it", () => {
    expect(readTestAsk("I write maths on Monday", TODAY)?.date).toBe("2027-01-25");
    expect(readTestAsk("I'm writing calculus tomorrow", TODAY)).toEqual({ date: "2027-01-21", subject: "maths" });
    expect(readTestAsk("My test is next Tuesday.", TODAY)?.date).toBe("2027-01-26");
    expect(readTestAsk("I have a test on the 28th", TODAY)?.date).toBe("2027-01-28");
  });

  it("takes a bare day as the test day when Kopallo just asked when the test is", () => {
    expect(mergeFacts({}, "Tomorrow.", TODAY, "Good luck! When's your test?").testDay).toBe("2027-01-21");
    expect(mergeFacts({}, "Next Tuesday", TODAY, "Which day is the exam?").testDay).toBe("2027-01-26");
    // Without that question, "tomorrow" is just a word.
    expect(mergeFacts({}, "Tomorrow.", TODAY, "Shall we try another one?").testDay).toBeUndefined();
  });

  it("keeps the test day even when the line is answered in code", async () => {
    const t = await onCall([text("Okay!"), text("Okay!")]);
    await ws(t, { type: "prompt", voicePrompt: "I'm writing maths tomorrow, calculus.", last: true });
    const record = await t.store.getRecord(factsKey("c1"), Math.floor(T0 / 1000));
    expect(record).toMatchObject({ testDay: "2027-01-21", topics: ["calculus"] });
    expect(events(t, "call_facts").at(-1)).toMatchObject({ testDay: true, topics: 1 });
  });
});

describe("waiting for the rest of a sentence", () => {
  it("knows a line that stops mid-sentence", () => {
    expect(looksUnfinished("Hi, my name's Kop, I'm in")).toBe(true);
    expect(looksUnfinished("So the answer is,")).toBe(true);
    expect(looksUnfinished("I think it's um")).toBe(true);
    expect(looksUnfinished("Wait...")).toBe(true);
    expect(looksUnfinished("I'm in grade 12.")).toBe(false);
    expect(looksUnfinished("What's the derivative of x squared plus 3x?")).toBe(false);
    expect(looksUnfinished("I think I get it")).toBe(false);
  });

  it("answers both halves together when the learner carries on", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("Nice to meet you, Kop! Grade 12 is a big year.")], calls);
    let carriedOn = false;
    t.ctx.turn.sleep = async () => {
      if (carriedOn) return;
      carriedOn = true;
      await ws(t, { type: "prompt", voicePrompt: "grade 12.", last: true });
    };
    await ws(t, { type: "prompt", voicePrompt: "Hi, my name's Kop, I'm in", last: true });
    expect(calls).toHaveLength(1);
    const request = JSON.stringify(calls[0].messages);
    expect(request).toContain("I'm in");
    expect(request).toContain("grade 12");
    expect(events(t, "waited_for_rest")).toContainEqual({ connectionId: "c1", more: true });
    expect(events(t, "turn_timing")).toHaveLength(1);
    expect(events(t, "turn_timing")[0].outcome).toBe("answered");
    expect(events(t, "call_facts").at(-1)).toMatchObject({ name: true, grade: true });
  });

  it("answers a finished sentence at once", async () => {
    const t = await onCall([text("Sure!")]);
    await ws(t, { type: "prompt", voicePrompt: "Can you help me with functions?", last: true });
    expect(events(t, "waited_for_rest")).toHaveLength(0);
    expect(said(t)).toBe("Sure!");
  });
});

describe("saying why a reply stopped", () => {
  it("logs caller_cut_in when the learner talks over Kopallo", async () => {
    const t = await onCall([]);
    const reply = text("So the derivative of x squared is two x, and the derivative of three x is three.");
    reply.afterFirstDelta = async () => {
      await ws(t, { type: "interrupt", utteranceUntilInterrupt: "So the", durationUntilInterruptMs: 400 });
    };
    (t.ctx.turn as { stream: unknown }).stream = scriptedStream([reply]);
    await ws(t, { type: "prompt", voicePrompt: "What's the derivative of x squared plus 3x?", last: true });
    const timing = events(t, "turn_timing").at(-1)!;
    expect(timing).toMatchObject({ outcome: "superseded", stoppedBy: "caller_cut_in" });
    expect(typeof timing.spokenChars).toBe("number");
  });

  it("logs more_words when more of the learner's words arrive", async () => {
    const t = await onCall([]);
    const reply = text("Okay, let's look at functions together, step by step.");
    reply.afterFirstDelta = async () => {
      await t.store.enqueue("c1", "on the domain", "turn-newer");
    };
    (t.ctx.turn as { stream: unknown }).stream = scriptedStream([reply]);
    await ws(t, { type: "prompt", voicePrompt: "Can you help me with functions?", last: true });
    expect(events(t, "turn_timing").at(-1)).toMatchObject({ outcome: "superseded", stoppedBy: "more_words" });
    expect(events(t, "turn_summary").at(-1)).toMatchObject({ stoppedBy: "more_words" });
  });

  it("logs no reason on a turn that finished", async () => {
    const t = await onCall([text("Sure!")]);
    await ws(t, { type: "prompt", voicePrompt: "Can you help me with functions?", last: true });
    const timing = events(t, "turn_timing").at(-1)!;
    expect(timing.outcome).toBe("answered");
    expect(timing).not.toHaveProperty("stoppedBy");
  });
});

describe("no silence while a tool call is written", () => {
  it("says what it's doing as soon as the tool call starts", async () => {
    let atToolStart = "";
    const t = await onCall([]);
    const toolRound: Scripted = {
      deltas: [],
      message: {
        content: [{ type: "tool_use", id: "tu1", name: "check_working", input: { lines: ["2x + 3"] } } as never],
        stop_reason: "tool_use",
      },
      afterToolStart: async () => {
        // Give the phrase's send a moment, as the real tool input takes a while to write.
        await new Promise((res) => setTimeout(res, 20));
        atToolStart = said(t);
      },
    };
    (t.ctx.turn as { stream: unknown }).stream = scriptedStream([toolRound, text("Yes, that's right: two x plus three.")]);
    await ws(t, { type: "prompt", voicePrompt: "Is the derivative 2x + 3?", last: true });
    expect(atToolStart).toBe("One moment, I'm checking your working. ");
    // Said once, then the answer.
    expect(said(t)).toBe("One moment, I'm checking your working. Yes, that's right: two x plus three.");
  });

  it("sends words written before the tool call at once too", async () => {
    let atToolStart = "";
    const t = await onCall([]);
    const toolRound: Scripted = {
      deltas: ["Let me ", "check"],
      message: {
        content: [
          { type: "text", text: "Let me check", citations: null },
          { type: "tool_use", id: "tu1", name: "check_working", input: { lines: ["2x + 3"] } } as never,
        ],
        stop_reason: "tool_use",
      },
      afterToolStart: async () => {
        await new Promise((res) => setTimeout(res, 20));
        atToolStart = said(t);
      },
    };
    (t.ctx.turn as { stream: unknown }).stream = scriptedStream([toolRound, text("Yes, that's right.")]);
    await ws(t, { type: "prompt", voicePrompt: "Is the derivative 2x + 3?", last: true });
    expect(atToolStart).toBe("Let me check ");
    expect(said(t)).toBe("Let me check Yes, that's right.");
  });
});

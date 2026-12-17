import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { handleWs } from "../src/ws/handler";
import { planKey } from "../src/features/flow";
import { readDailyTime, sayClock, topicFromShortAnswer, topicsIn } from "../src/features/planFlow";
import { readTestDay } from "../src/features/testDay";
import { learnerRepeated, reasked } from "../src/tutor/repeats";
import { conversationRelayTwiml } from "../src/twilio/twiml";
import { SYSTEM_PROMPT } from "../src/tutor/prompt";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";

const LINE = "+12723980306";
const LEARNER = "+27821234567";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);
const TODAY = "2027-01-20";

function liveConfig(over = {}) {
  return testConfig({
    publicBaseUrl: "https://abc123.lambda-url.us-east-1.on.aws",
    callbackLines: [LINE],
    schedulerRoleArn: "arn:aws:iam::123456789012:role/kopallo-scheduler",
    callbackTargetArn: "arn:aws:lambda:us-east-1:123456789012:function:kopallo-voice",
    photoTextNumbers: [],
    memoryDays: 30,
    recapFrom: LINE,
    ...over,
  });
}

function text(t: string): Scripted {
  return { deltas: t.match(/.{1,7}/gs)!, message: { content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn" } };
}

const setupFrame = { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: LINE };
const ws = (t: ReturnType<typeof makeContext>, body: unknown) =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(body) } as never);
const say = (t: ReturnType<typeof makeContext>, words: string) => ws(t, { type: "prompt", voicePrompt: words, last: true });
const said = (t: ReturnType<typeof makeContext>) =>
  spoken(t.sent)
    .filter((f) => f.type === "text")
    .map((f) => f.token)
    .join("");
const events = (t: ReturnType<typeof makeContext>, name: string) => t.logs.filter((l) => l.event === name).map((l) => l.detail ?? {});

async function onCall(replies: Scripted[] = [], calls: MessageCreateParamsNonStreaming[] = []) {
  const t = makeContext({ cfg: liveConfig(), now: () => T0, stream: scriptedStream(replies, calls) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", T0);
  await ws(t, setupFrame);
  t.sent.length = 0;
  return t;
}

/** Says a line and returns only what Kopallo said back to it. */
async function turn(t: ReturnType<typeof makeContext>, words: string): Promise<string> {
  t.sent.length = 0;
  await say(t, words);
  return said(t);
}

describe("the study plan, made in code (live test 7)", () => {
  it("goes from 'I have a test' to a texted plan with no AI at all, one short question at a time", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([], calls);
    expect(await turn(t, "I have a maths test next Tuesday")).toContain("Want me to text you a study plan");
    // The topic said after a pause is an answer, not an unclear yes or no.
    expect(await turn(t, "Calculus.")).toBe("Calculus, got it. Shall I text you a study plan for it, with checked practice questions?");
    // Day and topic are known, so the only question left is the time.
    expect(await turn(t, "yes")).toBe("Great. Want a short reminder text each day before the test? If so, what time suits you?");
    const done = await turn(t, "5 pm");
    expect(done).toMatch(/^(?:Okay, setting that up now\. )?Done! When we hang up, I'll text you your calculus study plan for Tuesday, with \d checked practice questions and a link to add it to your calendar\. You'll get a reminder text every day at 5 pm\.$/);
    expect(calls).toHaveLength(0);
    expect(events(t, "study_plan_made")[0]).toMatchObject({ days: 6, topics: 1, link: true, time: "said" });
    expect(events(t, "study_plan_made")[0].daily).toBeGreaterThan(0);
    const recap = (await t.store.getCall("c1"))!.recap!;
    expect(recap).toContain("calculus");
    expect(recap).toMatch(/https:\/\/abc123/);
    expect(await t.store.getRecord(planKey("c1"), Math.floor(T0 / 1000))).toBeNull();
  });

  it("asks only for what's missing, and takes 'Tuesday' and 'calculus' as answers", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([], calls);
    await turn(t, "I have a maths test");
    expect(await turn(t, "yes please")).toBe("Great. Which day is the test, and what topics does it cover?");
    expect(await turn(t, "Tuesday")).toBe("Tuesday, got it. What topics does it cover?");
    expect(await turn(t, "calculus")).toBe("Calculus, got it. Want a short reminder text each day before the test? If so, what time suits you?");
    expect(await turn(t, "no thanks")).toMatch(/^(?:Okay, setting that up now\. )?Done! .*calculus study plan for Tuesday.*\. I'll also send one reminder before the test\.$/);
    expect(calls).toHaveLength(0);
    expect(events(t, "plan_slot_filled").map((e) => e.slot)).toEqual(["day", "topics", "time"]);
  });

  it("fills both from one answer, and uses 5 pm when they just say yes", async () => {
    const t = await onCall([]);
    await turn(t, "I have a maths test");
    await turn(t, "yes");
    expect(await turn(t, "Friday, it's on trigonometry and functions")).toBe(
      "Friday and trigonometry and functions and graphs, got it. Want a short reminder text each day before the test? If so, what time suits you?",
    );
    expect(await turn(t, "yes")).toContain("I set the daily reminder for 5 pm");
    expect(events(t, "study_plan_made")[0]).toMatchObject({ topics: 2, time: "default" });
  });

  it("hands a question back to the AI with a note, then moves on rather than asking a third time", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("It's a plan of what to study each day. Which day is the test?"), text("No problem. Want a daily reminder text?")], calls);
    await turn(t, "I have a maths test on calculus");
    await turn(t, "yes");
    await turn(t, "what do you mean by a study plan?");
    expect(JSON.stringify(calls[0].messages)).toContain('asked: \\"Which day is the test?\\"');
    expect(events(t, "plan_slot_reask")[0]).toMatchObject({ tries: 1, movedOn: false });
    await turn(t, "hmm I really can't remember what the teacher said about it");
    expect(events(t, "plan_slot_reask")[1]).toMatchObject({ tries: 2, movedOn: true });
    expect(await turn(t, "6")).toContain("every day at 6 pm");
  });

  it("drops the plan when they change their mind", async () => {
    const t = await onCall([]);
    await turn(t, "I have a maths test");
    await turn(t, "yes");
    expect(await turn(t, "never mind")).toBe("No problem, no plan then. What would you like to work on?");
    expect(events(t, "study_plan_dropped")).toHaveLength(1);
  });
});

describe("reading short answers", () => {
  it("reads topics in the learner's words", () => {
    expect(topicsIn("Calculus.")).toEqual(["calculus"]);
    expect(topicsIn("derivatives and first principles")).toEqual(["first principles", "derivatives"]);
    expect(topicsIn("calculus, mostly tangents")).toEqual(["tangents"]);
    expect(topicsIn("trig and probability")).toEqual(["trigonometry", "probability"]);
    expect(topicsIn("yes")).toEqual([]);
    expect(topicFromShortAnswer("transformations")).toBe("transformations");
    expect(topicFromShortAnswer("everything")).toBe("everything for the term");
    expect(topicFromShortAnswer("what do you mean?")).toBeNull();
  });

  it("reads a day said on its own", () => {
    expect(readTestDay("Tuesday", TODAY)).toBe("2027-01-26");
    expect(readTestDay("tomorrow", TODAY)).toBe("2027-01-21");
    expect(readTestDay("the 29th", TODAY)).toBe("2027-01-29");
    expect(readTestDay("29th", TODAY)).toBe("2027-01-29");
    expect(readTestDay("I don't know", TODAY)).toBeNull();
    expect(readTestDay("next week", TODAY)).toBeNull();
    expect(readTestDay("calculus", TODAY)).toBeUndefined();
  });

  it("reads a time, as afternoon when it's a bare small hour, inside texting hours", () => {
    expect(readDailyTime("5 pm", 7, 20)).toEqual({ time: "17:00", moved: false });
    expect(readDailyTime("five", 7, 20)).toEqual({ time: "17:00", moved: false });
    expect(readDailyTime("17:30", 7, 20)).toEqual({ time: "17:30", moved: false });
    expect(readDailyTime("half past four", 7, 20)).toEqual({ time: "16:30", moved: false });
    expect(readDailyTime("in the evening", 7, 20)).toEqual({ time: "18:00", moved: false });
    expect(readDailyTime("10 pm", 7, 20)).toEqual({ time: "20:00", moved: true });
    expect(readDailyTime("yes", 7, 20)).toBeNull();
    expect(sayClock("16:30")).toBe("4:30 pm");
  });
});

describe("making 'I had to repeat myself' visible", () => {
  it("spots the learner saying the same thing again", () => {
    expect(learnerRepeated("I have a maths test on calculus", ["something else", "I have a maths test on calculus"])).toBe(1);
    expect(learnerRepeated("calculus", ["I need help with my calculus homework for school tomorrow"])).toBeNull();
    expect(learnerRepeated("calculus", ["the test is on calculus"])).toBe(1);
    expect(learnerRepeated("yes", ["yes"])).toBeNull();
  });

  it("spots Kopallo asking a question it already asked", () => {
    expect(reasked("Okay. Which topics does the test cover?", ["Good luck! Which topics does the test cover?"])).toBe(true);
    expect(reasked("Sorry, which topics are in it?", ["Which topics are in it?"])).toBe(true);
    expect(reasked("Great. What time suits you?", ["Which topics does the test cover?"])).toBe(false);
    expect(reasked("Does that make sense?", ["Does that make sense?"])).toBe(false);
  });

  it("logs learner_repeated and kopallo_reasked on the turn, with no words", async () => {
    const t = await onCall([text("Which topics are in it?"), text("Sorry, which topics are in it?")]);
    await turn(t, "can you help me get ready for my calculus exam");
    await turn(t, "can you help me get ready for my calculus exam");
    expect(events(t, "learner_repeated")[0]).toMatchObject({ turnsAgo: 1 });
    expect(events(t, "kopallo_reasked")).toHaveLength(1);
    const summary = events(t, "turn_summary").pop()!;
    expect(summary).toMatchObject({ learnerRepeated: true, reasked: true });
  });
});

describe("listening settings and the prompt", () => {
  it("waits 700 ms of silence before ending a turn, and needs surer speech to interrupt", () => {
    const xml = conversationRelayTwiml(liveConfig());
    expect(xml).toContain('turnMinSilence="700"');
    expect(xml).toContain('interruptSensitivity="medium"');
    expect(xml).not.toContain("turnDetection");
    expect(conversationRelayTwiml(liveConfig({ turnDetection: true, turnMinSilenceMs: 900, interruptSensitivity: "low" }))).toMatch(
      /turnMinSilence="900".*interruptSensitivity="low".*turnDetection="true"/,
    );
  });

  it("tells the AI to take short answers and never re-ask", () => {
    expect(SYSTEM_PROMPT).toContain("Never ask for something they already told you");
    expect(SYSTEM_PROMPT).toContain("answers your last question");
    expect(SYSTEM_PROMPT).toContain("One or two short spoken sentences");
    expect(SYSTEM_PROMPT).not.toContain("say you didn't catch that and ask again");
  });
});

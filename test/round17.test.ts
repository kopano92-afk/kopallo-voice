import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { handleWs } from "../src/ws/handler";
import { SYSTEM_PROMPT } from "../src/tutor/prompt";
import { checkSpokenSteps, findProblem, spokenMath, stepNote } from "../src/tutor/stepCheck";
import { isFiller, offerKey, textOrRead } from "../src/features/flow";
import { readSet } from "../src/features/practice";
import { smsFailure, countryPart } from "../src/twilio/sms";
import { callerKey } from "../src/callerKey";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";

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

function toolUse(name: string, input: Record<string, unknown>): Scripted {
  return { deltas: [], message: { content: [{ type: "tool_use", id: "toolu_1", name, input } as never], stop_reason: "tool_use" } };
}

const ws = (t: ReturnType<typeof makeContext>, body: unknown, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId }, headers: {}, body: JSON.stringify(body) } as never);
const setupFrame = () => ({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: LINE });
const say = (t: ReturnType<typeof makeContext>, words: string) => ws(t, { type: "prompt", voicePrompt: words, last: true });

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

const events = (t: ReturnType<typeof makeContext>, name: string) => t.logs.filter((l) => l.event === name).map((l) => l.detail ?? {});

// ---- Answers to "text them or read them out?" ------------------------------------

describe("reading the answer to the text offer", () => {
  it("hears longer and question-shaped answers that ask for a text", () => {
    for (const y of [
      "Yes, please text them to my phone.",
      "Can you text them?",
      "Can you please send them to my phone number?",
      "Yeah send them",
      "Uh, SMS please",
      "yes",
      "okay",
      "Send them to my number please, I'll read them later",
    ]) {
      expect(textOrRead(y), y).toBe("yes");
    }
  });

  it("hears read-out and don't-text answers as no", () => {
    for (const n of ["Read them out please", "Don't text, just read", "I'd rather you read them to me", "no", "out loud"]) {
      expect(textOrRead(n), n).toBe("no");
    }
  });

  it("leaves unclear answers and sounds unanswered", () => {
    expect(textOrRead("Hmm what was that?")).toBeNull();
    expect(textOrRead("How long will it take?")).toBeNull();
    expect(isFiller("Um.")).toBe(true);
    expect(isFiller("hmm, let me see")).toBe(true);
    expect(isFiller("yes")).toBe(false);
  });
});

describe("texting practice questions (live test 4)", () => {
  it("texts after a long, polite yes with a question mark, and says Sent only after Twilio took it", async () => {
    const t = await onCall([]);
    await say(t, "give me 10 questions about solve for x");
    expect(said(t)).toContain("Shall I text them");
    t.sent.length = 0;

    await say(t, "Can you please text them to my phone number?");
    expect(t.portLog.texts).toHaveLength(1);
    expect(t.portLog.texts[0].to).toBe(LEARNER);
    expect(t.portLog.texts[0].from).toBe(LINE);
    expect(said(t)).toContain("Sent!");
    expect(events(t, "practice_texted")).toHaveLength(1);
    expect(events(t, "flow_offer_heard")[0]).toMatchObject({ kind: "text", answer: "yes" });
  });

  it("keeps the offer waiting through an um, then texts on yes", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("Take your time.")], liveConfig(), calls);
    await say(t, "give me 10 questions about solve for x");
    await say(t, "um");
    expect(await t.store.getRecord(offerKey("c1"), Math.floor(T0 / 1000))).toMatchObject({ kind: "text" });
    await say(t, "yes");
    expect(t.portLog.texts).toHaveLength(1);
  });

  it("after an unclear answer, tells the AI how to send, and the AI's tool call really texts them", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([toolUse("practice_questions", { number_ok: true }), text("Done, they're in your texts.")], liveConfig(), calls);
    await say(t, "give me 10 questions about solve for x");
    await say(t, "How long will it take?");
    const note = JSON.stringify(calls[0].messages);
    expect(note).toContain("call practice_questions with only number_ok true");
    expect(note).toContain("Never say you're sending without calling the tool");
    expect(calls[0].tools!.map((x) => (x as { name: string }).name)).toContain("practice_questions");
    expect(t.portLog.texts).toHaveLength(1);
    expect(events(t, "practice_texted")).toHaveLength(1);
    expect((await readSet(t.store, KEY, T0))!.texted).toBe(true);
    // The offer stays for one more try, so a plain "yes" next still works; it isn't texted twice.
    expect(await t.store.getRecord(offerKey("c1"), Math.floor(T0 / 1000))).toMatchObject({ kind: "text", unclear: 1 });
  });

  it("doesn't text the same set twice", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([toolUse("practice_questions", { number_ok: true }), text("Sent."), text("They're in your texts.")], liveConfig(), calls);
    await say(t, "give me 10 questions about solve for x");
    await say(t, "How long will it take?");
    await say(t, "yes text them");
    expect(t.portLog.texts).toHaveLength(1);
    expect(JSON.stringify(calls[2].messages)).toContain("already texted these 10 questions");
  });

  it("when Twilio refuses, logs the error code without the number and never says Sent", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("Sorry, the text didn't go. Here's question one.")], liveConfig(), calls);
    t.ctx.ports.sendSms = async (to) => {
      throw Object.assign(new Error(`Permission to send an SMS has not been enabled for the region indicated by the 'To' number: ${to}.`), {
        code: 21408,
        status: 400,
        moreInfo: "https://www.twilio.com/docs/errors/21408",
      });
    };
    await say(t, "give me 10 questions about solve for x");
    await say(t, "yes");
    const failed = events(t, "practice_text_failed")[0];
    expect(failed).toMatchObject({ code: 21408, httpStatus: 400, by: "flow" });
    expect(JSON.stringify(failed)).not.toContain("821234567");
    expect(said(t)).not.toContain("Sent!");
    expect(JSON.stringify(calls[0].messages)).toContain("the text didn't send just now");
    expect(events(t, "practice_texted")).toHaveLength(0);
  });

  it("tells the AI never to say it's sending without the tool", () => {
    expect(SYSTEM_PROMPT).toContain("never say you're texting or sending something without calling the tool in that reply");
  });
});

describe("Twilio error details for the logs", () => {
  it("keeps the code and drops phone numbers", () => {
    const f = smsFailure(Object.assign(new Error("Message to +27 82 123 4567 blocked"), { code: 21610, status: 400 }));
    expect(f).toMatchObject({ code: 21610, httpStatus: 400 });
    expect(f.error).not.toMatch(/\d{5,}/);
    expect(smsFailure("nope")).toMatchObject({ code: null, error: "unknown" });
    expect(countryPart("+27821234567")).toBe("+27");
    expect(countryPart("+12723980306")).toBe("+1");
  });
});

// ---- Checking spoken steps -----------------------------------------------------------

const asked = (words: string): MessageParam[] => [
  { role: "user", content: [{ type: "text", text: "(Kopallo note, not said by the learner: the call starts.)\nCan you help me with homework" }] },
  { role: "assistant", content: [{ type: "text", text: words }] },
];

describe("turning spoken maths into lines", () => {
  it("reads number words, operators and brackets", () => {
    expect(spokenMath("two x plus three equals eleven")).toEqual(["2x + 3 = 11"]);
    expect(spokenMath("2 x plus 3 is equal to 11")).toEqual(["2x + 3 = 11"]);
    expect(spokenMath("so 2x equals 7 and x is 3.5")).toEqual(["2x = 7", "x = 3.5"]);
    expect(spokenMath("x equals minus three")).toEqual(["x = - 3"]);
    expect(spokenMath("three open bracket x minus two close bracket equals twelve")).toEqual(["3 (x - 2) = 12"]);
    expect(spokenMath("x is three and a half")).toEqual(["x = 3.5"]);
    expect(spokenMath("x equals seven over two")).toEqual(["x = 7 / 2"]);
    expect(spokenMath("open bracket x plus one close bracket open bracket x plus six close bracket", true)).toEqual(["(x + 1) (x + 6)"]);
    expect(spokenMath("I'm fine thanks, how are you?")).toEqual([]);
  });

  it("finds the problem Kopallo or the learner set", () => {
    expect(findProblem(asked("Sure! Let's solve two x plus three equals eleven. What's your first step?"))).toEqual({ line: "2x + 3 = 11", kind: "equation" });
    expect(findProblem(asked("Question three: factorise x squared plus five x plus six."))).toEqual({ line: "x ^ 2 + 5x + 6", kind: "expression" });
    expect(findProblem(asked("You said two x equals seven. Have another look."))).toBeNull();
  });
});

describe("checking each spoken step against the problem", () => {
  const h = asked("Sure! Let's solve two x plus three equals eleven. What's your first step?");

  it("flags a wrong step", () => {
    const r = checkSpokenSteps("I take away three so two x equals seven", h)!;
    expect(r.checked).toEqual([{ line: "2x = 7", ok: false, why: expect.any(String) }]);
    const note = stepNote(r);
    expect(note).toContain('"2x = 7" is WRONG');
    expect(note).toContain("Don't call it right and don't praise it");
    expect(note).toContain("Never say the answer");
  });

  it("passes right steps and right answers, including 'the answer is'", () => {
    expect(checkSpokenSteps("two x equals eight", h)!.checked[0].ok).toBe(true);
    expect(checkSpokenSteps("x equals four", h)!.checked[0].ok).toBe(true);
    expect(checkSpokenSteps("the answer is 4", h)!.checked[0].ok).toBe(true);
    expect(stepNote(checkSpokenSteps("x equals four", h)!)).toContain("is correct");
  });

  it("finds the slip in the middle of several steps", () => {
    const r = checkSpokenSteps("Two x equals eight, so x is three and a half", h)!;
    expect(r.checked.map((c) => c.ok)).toEqual([true, false]);
    expect(stepNote(r)).toContain('"x = 3.5" is WRONG');
  });

  it("checks a problem and a step said together", () => {
    const r = checkSpokenSteps("help me with 5x minus 2 equals 13, I got 5x = 11", [])!;
    expect(r.problem).toBe("5x - 2 = 13");
    expect(r.checked[0].ok).toBe(false);
  });

  it("checks factorising only when the factors have brackets", () => {
    const f = asked("Question three: factorise x squared plus five x plus six.");
    expect(checkSpokenSteps("open bracket x plus two close bracket open bracket x plus three close bracket", f)!.checked[0].ok).toBe(true);
    expect(checkSpokenSteps("open bracket x plus one close bracket open bracket x plus six close bracket", f)!.checked[0].ok).toBe(false);
    expect(checkSpokenSteps("x plus 2 times x plus 3", f)).toBeNull();
  });

  it("stays quiet with no maths, no problem, or another letter", () => {
    expect(checkSpokenSteps("Hi, how are you?", h)).toBeNull();
    expect(checkSpokenSteps("x equals four", [])).toBeNull();
    expect(checkSpokenSteps("y equals four", h)).toBeNull();
  });
});

describe("a call where the learner says a wrong step (live test 4)", () => {
  it("tells the AI the step is wrong before it answers, and logs the count", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall(
      [text("Sure! Let's solve two x plus three equals eleven. What's your first step?"), text("Not quite. Check what you took from eleven.")],
      liveConfig(),
      calls,
    );
    await say(t, "help me solve 2x plus 3 equals 11");
    await say(t, "I took away three, so two x equals seven");
    const req = JSON.stringify(calls[1].messages);
    expect(req).toContain('\\"2x = 7\\" is WRONG');
    expect(events(t, "step_check")[0]).toMatchObject({ checked: 1, wrong: 1 });
    expect(events(t, "turn_summary").at(-1)).toMatchObject({ stepsChecked: 1, stepsWrong: 1 });
    // Only for this request: the stored history keeps the learner's own words.
    const call = await t.store.getCall("c1");
    expect(JSON.stringify(call!.history)).not.toContain("is WRONG");
  });

  it("tells the AI every step must be checked before praise", () => {
    expect(SYSTEM_PROMPT).toContain("Check every step or answer the learner says before you react to it, even one line");
    expect(SYSTEM_PROMPT).toContain("Never praise a step without a checked result");
  });
});

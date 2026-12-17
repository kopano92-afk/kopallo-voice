import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { handleWs } from "../src/ws/handler";
import { readPracticeAsk, readTimeAsk } from "../src/features/flow";
import { readTestAsk } from "../src/features/testDay";
import { isGoodbye } from "../src/features/goodbye";
import { factsKey, factsNote, gradeIn, makeFactKeeper, mergeFacts, nameIn } from "../src/tutor/callFacts";
import { mathsForSpeech, SpeechChunker } from "../src/tutor/speech";
import { buildUserText } from "../src/tutor/turn";
import { conversationRelayTwiml } from "../src/twilio/twiml";
import { DEFAULT_VOICE } from "../src/config";
import { SYSTEM_PROMPT } from "../src/tutor/prompt";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";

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

function requestText(call: MessageCreateParamsNonStreaming): string {
  return JSON.stringify(call.messages);
}

describe("the call's running summary of what the learner said", () => {
  it("reads a first name, a grade, topics and a test day", () => {
    expect(nameIn("hi, my name is lerato")).toBe("Lerato");
    expect(nameIn("you can call me Thabo")).toBe("Thabo");
    expect(nameIn("call me back in 10 minutes")).toBeUndefined();
    expect(nameIn("I'm fine thanks")).toBeUndefined();
    expect(gradeIn("I'm in grade 11")).toBe(11);
    expect(gradeIn("I'm doing matric")).toBe(12);
    expect(gradeIn("this is a grade 10 question")).toBeUndefined();
    const f = mergeFacts(mergeFacts({}, "my name is Lerato and I'm in grade twelve", TODAY), "I have a calculus test on Friday", TODAY);
    expect(f).toEqual({ name: "Lerato", grade: 12, topics: ["calculus"], testDay: "2027-01-22" });
    expect(factsNote(f, TODAY)).toBe(
      "(Kopallo note, not said by the learner: what the learner has told you on this call: their name is Lerato (use it now and then, not every reply); grade 12; topics: calculus; test on Friday (2027-01-22). Use these and never ask for them again.)",
    );
    expect(factsNote({}, TODAY)).toBeNull();
  });

  it("gives the AI the facts on every later turn, and logs only counts", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("Nice to meet you, Lerato! What are we working on?"), text("Okay, let's do a derivative.")], calls);
    await ws(t, { type: "prompt", voicePrompt: "my name is Lerato, I'm in grade 12", last: true });
    await ws(t, { type: "prompt", voicePrompt: "can we do some derivatives", last: true });
    expect(calls).toHaveLength(2);
    expect(requestText(calls[1])).toContain("their name is Lerato");
    expect(requestText(calls[1])).toContain("grade 12");
    const logged = JSON.stringify(events(t, "call_facts"));
    expect(logged).not.toContain("Lerato");
    expect(events(t, "call_facts").at(-1)).toMatchObject({ facts: 3, name: true, grade: true, topics: 1, testDay: false });
  });

  it("keeps the facts only for the call", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 });
    const keep = makeFactKeeper({ cfg: liveConfig(), store: t.store, now: () => T0, log: () => undefined });
    await t.store.createCall("c1", T0);
    const call = (await t.store.getCall("c1"))!;
    await keep("c1", call, "I'm in grade 10");
    expect(await t.store.getRecord(factsKey("c1"), Math.floor(T0 / 1000))).toEqual({ grade: 10 });
    const after = Math.floor(T0 / 1000) + liveConfig().maxCallSeconds + 601;
    expect(await t.store.getRecord(factsKey("c1"), after)).toBeNull();
  });
});

describe("speaking sooner and more naturally", () => {
  it("says maths symbols in words, as a South African teacher would", () => {
    expect(mathsForSpeech("f(x) = 3x^2 - 2x + 1")).toBe("f(x) equals 3x squared minus 2x plus 1");
    expect(mathsForSpeech("√16 is 4, and 3/4 of 12 is 9")).toBe("square root of 16 is 4, and 3 over 4 of 12 is 9");
    expect(mathsForSpeech("x ≤ 5 and 50% of 20")).toBe("x is less than or equal to 5 and 50 percent of 20");
    expect(mathsForSpeech("2^(x+1)")).toBe("2 to the power of x plus 1");
    expect(mathsForSpeech("x = -3")).toBe("x equals minus 3");
    // Words and dashes in prose stay as they are.
    expect(mathsForSpeech("a well-known step-by-step method, grade 10-12")).toBe("a well-known step-by-step method, grade 10-12");
  });

  it("starts speaking a long first sentence before it ends", () => {
    const c = new SpeechChunker();
    expect(c.push("So the first thing we want to do here is take the derivative of each term")).toEqual(["So the first thing we want to "]);
    const d = new SpeechChunker();
    expect(d.push("Nice, that's right. ")).toEqual(["Nice, that's right. "]);
  });

  it("logs when the AI was asked and how long the first phrase was", async () => {
    const t = await onCall([text("Okay, let's look at it together.")]);
    await ws(t, { type: "prompt", voicePrompt: "can you help me with my homework", last: true });
    const timing = events(t, "turn_timing").at(-1)!;
    expect(timing).toHaveProperty("aiAskedMs");
    expect(typeof timing.firstPhraseChars).toBe("number");
  });

  it("tells the AI not to repeat what the learner cut off", () => {
    expect(buildUserText({ carry: "", heardNote: "So the derivative of", pending: ["wait I get it"] })).toContain("don't repeat the rest unless they ask");
  });

  it("asks for a natural spoken style", () => {
    expect(SYSTEM_PROMPT).toContain('Talk like a warm person: contractions, everyday words');
  });

  it("uses Twilio's recommended ElevenLabs v4 model for the English voice by default", () => {
    expect(DEFAULT_VOICE).toBe("UgBBYS2sOqTuMpoF3BR0-v4");
    const xml = conversationRelayTwiml(testConfig({ voice: DEFAULT_VOICE }));
    expect(xml).toContain('voice="UgBBYS2sOqTuMpoF3BR0-v4"');
  });

  it("reads TTS_VOICE, with 'default' leaving the voice to Twilio", async () => {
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
        GROQ_API_KEY: "gsk_" + "a".repeat(40),
      });
      delete process.env.TTS_VOICE;
      delete process.env.TTS_PROVIDER;
      expect(loadConfig().voice).toBe(DEFAULT_VOICE);
      process.env.TTS_VOICE = "default";
      expect(loadConfig().voice).toBeNull();
      process.env.TTS_VOICE = "Fahco4VZzobUeiPqni1S-v4";
      expect(loadConfig().voice).toBe("Fahco4VZzobUeiPqni1S-v4");
      delete process.env.TTS_VOICE;
      process.env.TTS_PROVIDER = "Google";
      expect(loadConfig().voice).toBeNull();
    } finally {
      process.env = saved;
    }
  });
});

describe("tasks from natural phrasing", () => {
  it("takes 'give me a sec' and 'hold on' as a short pause, not a one-second timer", () => {
    expect(readTimeAsk("give me a sec")).toEqual({ seconds: null, callBack: false, justThinking: true });
    expect(readTimeAsk("hold on let me try")).toEqual({ seconds: null, callBack: false, justThinking: true });
    expect(readTimeAsk("give me a second to write it down")).toEqual({ seconds: null, callBack: false, justThinking: true });
    // An answer that starts with "hold on" is still an answer.
    expect(readTimeAsk("hold on I think it's 12")).toBeNull();
  });

  it("books a call back from 'phone me in 15 minutes'", () => {
    expect(readTimeAsk("phone me in 15 minutes")).toEqual({ seconds: 900, callBack: true, justThinking: false });
  });

  it("makes practice from 'text me some questions'", () => {
    expect(readPracticeAsk("can you text me some questions on functions")).toEqual({ count: 5, topic: null });
    expect(readPracticeAsk("sms me ten questions on factorising")).toEqual({ count: 10, topic: "factorise" });
  });

  it("hears 'I'm writing maths tomorrow' as a test, the South African way", () => {
    expect(readTestAsk("I'm writing maths tomorrow", TODAY)).toEqual({ date: "2027-01-21", subject: "maths" });
    expect(readTestAsk("we're writing paper 1 on Friday", TODAY)).toEqual({ date: "2027-01-22", subject: null });
    expect(readTestAsk("test next Monday", TODAY)).toEqual({ date: "2027-01-25", subject: null });
    expect(readTestAsk("I'm writing the answer down", TODAY)).toBeNull();
  });

  it("hangs up on 'I gotta go', but not on 'I need to go through this'", () => {
    expect(isGoodbye("I gotta go")).toBe(true);
    expect(isGoodbye("sorry I need to go now")).toBe(true);
    expect(isGoodbye("speak to you later")).toBe(true);
    expect(isGoodbye("I need to go through this again")).toBe(false);
  });

  it("says a short line while it saves the study plan, so the line isn't silent", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([], calls);
    await ws(t, { type: "prompt", voicePrompt: "I have a calculus test on Friday", last: true });
    await ws(t, { type: "prompt", voicePrompt: "yes please", last: true });
    t.sent.length = 0;
    await ws(t, { type: "prompt", voicePrompt: "no thanks", last: true });
    const tokens = spoken(t.sent).filter((f) => f.type === "text");
    expect(tokens[0]).toMatchObject({ token: "Okay, setting that up now. ", last: false });
    expect(said(t)).toMatch(/^Okay, setting that up now\. Done! When we hang up, I'll text you your calculus study plan for Friday/);
    expect(calls).toHaveLength(0);
    // Only the line that says what happened is kept in the history.
    const history = JSON.stringify((await t.store.getCall("c1"))!.history);
    expect(history).not.toContain("setting that up");
  });
});

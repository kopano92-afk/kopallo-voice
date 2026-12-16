import { describe, expect, it } from "vitest";
import twilio from "twilio";
import type { HttpEvent } from "../src/http/common";
import { handleVoice, KIND_PARAM, OUTBOUND_TRY } from "../src/http/voice";
import { handleCallbackAnswer } from "../src/http/callbackAnswer";
import { handleWs } from "../src/ws/handler";
import { callerKey } from "../src/callerKey";
import { escapeXml, conversationRelayTwiml } from "../src/twilio/twiml";
import { languageMessage, transcriptionsFor } from "../src/features/languages";
import { ACCEPT_AFTER_MS, readLanguage } from "../src/features/languageSwitch";
import { detectMix, makeLanguageFollower } from "../src/features/languageFollow";
import { BOOK_TOOL, LANGUAGE_TOOL, LOG_TOOL, TEACH_BACK_TOOL, languageKey, topicKey } from "../src/features/tools";
import { getMemory } from "../src/features/memory";
import { GREETING_CUT, buildUserText } from "../src/tutor/turn";
import { SYSTEM_PROMPT } from "../src/tutor/prompt";
import { ACCOUNT_SID, AUTH_TOKEN, makeContext, testConfig } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
const US_LINE = "+12723980306";
const LEARNER = "+27821234567";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);

function twilioPost(path: string, params: Record<string, string>): HttpEvent {
  const signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, BASE + path, params);
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
    body: Buffer.from(new URLSearchParams(params).toString()).toString("base64"),
    isBase64Encoded: true,
    requestContext: { http: { method: "POST", path, sourceIp: "198.51.100.7" } } as any,
  } as HttpEvent;
}

const ws = (t: ReturnType<typeof makeContext>, body: unknown, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId }, headers: {}, body: JSON.stringify(body) } as any);

/** Kop's live setup: one US number that rings his South African phone. */
function liveConfig(over = {}) {
  return testConfig({
    callbackLines: [US_LINE],
    schedulerRoleArn: "arn:aws:iam::123456789012:role/kopallo-scheduler",
    callbackTargetArn: "arn:aws:lambda:us-east-1:123456789012:function:kopallo-voice",
    photoTextNumbers: [],
    memoryDays: 30,
    ...over,
  });
}

const outboundSetup = (extra: Record<string, unknown> = {}) => ({
  type: "setup",
  sessionId: "VX1",
  accountSid: ACCOUNT_SID,
  callSid: "CA1",
  from: US_LINE,
  to: LEARNER,
  direction: "outbound-api",
  ...extra,
});

const languageFrames = (sent: { data: string }[]) => sent.map((s) => JSON.parse(s.data)).filter((f) => f.type === "language");
const REFUSED = { type: "error", description: "Invalid message received, code: 64107, type: language, error: Value of 'transcriptionLanguage' is invalid" };

describe("language switch codes Twilio accepts (live call fix)", () => {
  it("sends region codes first, with one fallback each", () => {
    const cfg = testConfig();
    // Twilio refused "zu-ZA" on the live call and accepted "multi", so isiZulu goes straight to "multi".
    expect(transcriptionsFor(cfg, "zu-ZA")).toEqual(["multi"]);
    expect(transcriptionsFor(cfg, "af-ZA")).toEqual(["multi", "af-ZA"]);
    expect(transcriptionsFor(cfg, "tn-ZA")).toEqual(["tn-ZA", "tn"]);
    expect(transcriptionsFor(cfg, "zu-ZA", true)).toEqual(["multi"]);
    // Once "multi" is refused on a call, it is never tried again.
    expect(transcriptionsFor(cfg, "af-ZA", false, false)).toEqual(["af-ZA"]);
    // Setswana isn't in Deepgram's mixed mode, so it never listens with "multi".
    expect(transcriptionsFor(cfg, "tn-ZA", true)).toEqual(["tn-ZA", "tn"]);
    expect(transcriptionsFor(cfg, "en-US")).toEqual(["en-US"]);
  });

  it("switches isiZulu with mixed listening first time, and logs the code that was accepted", async () => {
    let now = T0;
    const t = makeContext({ now: () => now });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    await t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, { language: "zu-ZA" });
    expect(languageFrames(t.sent)).toHaveLength(1);
    expect(languageFrames(t.sent)[0]).toMatchObject({ ttsLanguage: "zu-ZA", transcriptionLanguage: "multi", transcriptionProvider: "Deepgram", ttsProvider: "ElevenLabs" });

    // The learner answers a few seconds later with no error: the switch worked.
    now += ACCEPT_AFTER_MS + 1_000;
    const follow = makeLanguageFollower({ cfg: t.ctx.cfg, store: t.store, tools: t.ctx.turn.tools!, now: () => now, log: (e, d) => t.logs.push({ event: e, detail: d }) });
    const turn = await follow("c1", state, "yebo");
    expect(t.logs.find((l) => l.event === "language_switch_accepted")?.detail).toMatchObject({ to: "zu-ZA", transcription: "multi", attempt: 0 });
    // "multi" hears English too, but the learner asked for isiZulu alone, so the tutor answers in isiZulu.
    expect(turn!.note).toContain("the call is in isiZulu. Reply only in isiZulu");
    expect((await readLanguage({ cfg: t.ctx.cfg, store: t.store, now: () => now }, "c1")).pending).toBe(false);

    // A late error after the switch settled is left alone.
    now += 1_000;
    await ws(t, REFUSED);
    expect((await readLanguage({ cfg: t.ctx.cfg, store: t.store, now: () => now }, "c1")).current).toBe("zu-ZA");
  });

  it("doesn't count a switch as accepted when the learner speaks again straight away", async () => {
    let now = T0;
    const t = makeContext({ now: () => now });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    await t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, { language: "af-ZA" });
    now += 1_000;
    const follow = makeLanguageFollower({ cfg: t.ctx.cfg, store: t.store, tools: t.ctx.turn.tools!, now: () => now, log: (e, d) => t.logs.push({ event: e, detail: d }) });
    await follow("c1", state, "ja");
    expect(t.logs.some((l) => l.event === "language_switch_accepted")).toBe(false);
    // So an error that comes now still gets its retry.
    await ws(t, REFUSED);
    expect(languageFrames(t.sent)[0]).toMatchObject({ ttsLanguage: "af-ZA", transcriptionLanguage: "multi" });
    expect(languageFrames(t.sent)[1]).toMatchObject({ ttsLanguage: "af-ZA", transcriptionLanguage: "af-ZA" });
  });

  it("ignores errors that aren't about language, and the follower never retries a refused language", async () => {
    let now = T0;
    const t = makeContext({ now: () => now });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    await t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, { language: "tn-ZA" });
    now += 500;
    await ws(t, { type: "error", description: "Failed to process the last text token" });
    expect(languageFrames(t.sent)).toHaveLength(1);
    await ws(t, REFUSED);
    now += 500;
    await ws(t, REFUSED);
    expect((await readLanguage({ cfg: t.ctx.cfg, store: t.store, now: () => now }, "c1")).failed).toEqual(["tn-ZA"]);
    const follow = makeLanguageFollower({ cfg: t.ctx.cfg, store: t.store, tools: t.ctx.turn.tools!, now: () => now, log: () => undefined });
    const turn = await follow("c1", state, "Ke a leboga, ga ke tlhaloganye gore jang");
    expect(turn!.language).toBe("en-US");
    expect(turn!.note).toContain("couldn't switch to it earlier");
    expect(languageFrames(t.sent)).toHaveLength(2);
  });
});

describe("mixed languages", () => {
  it("spots a line that mixes English with isiZulu or Afrikaans", () => {
    expect(detectMix("angazi how to factorise lokhu, ngicela help")).toBe("zu");
    expect(detectMix("ek weet nie how to do this one")).toBe("af");
    expect(detectMix("how do we get the factors")).toBeNull();
    expect(detectMix("Ngiyabonga, kodwa angiqondi lokhu")).toBeNull();
    // One word of isiZulu in an English line is still English.
    expect(detectMix("I don't understand the factors, ngicela")).toBeNull();
  });

  async function onCall() {
    let now = T0;
    const t = makeContext({ now: () => now });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    const follow = makeLanguageFollower({ cfg: t.ctx.cfg, store: t.store, tools: t.ctx.turn.tools!, now: () => now, log: (e, d) => t.logs.push({ event: e, detail: d }) });
    return { t, state, follow, later: (ms: number) => (now += ms) };
  }

  it("listens for both languages with an isiZulu voice, and keeps mixing when a line is only English", async () => {
    const { t, state, follow, later } = await onCall();
    const mixed = await follow("c1", state, "angazi how to factorise lokhu, ngicela help");
    expect(mixed!.language).toBe("zu-ZA");
    expect(mixed!.note).toContain("mixing English and isiZulu");
    expect(mixed!.note).toContain("mostly isiZulu, with English words where they use English");
    expect(languageFrames(t.sent)[0]).toMatchObject({ ttsLanguage: "zu-ZA", transcriptionLanguage: "multi", transcriptionProvider: "Deepgram", speechModel: "nova-3-general" });

    later(ACCEPT_AFTER_MS + 1_000);
    const english = await follow("c1", state, "so what about the plus five");
    expect(english!.language).toBe("zu-ZA");
    expect(english!.note).toContain("the call is mixing English and isiZulu");
    expect(languageFrames(t.sent)).toHaveLength(1);

    // A clear switch to another language still switches, without mixing.
    later(ACCEPT_AFTER_MS + 1_000);
    const af = await follow("c1", state, "Ek verstaan nou, maar wat as die getal negatief is");
    expect(af!.language).toBe("af-ZA");
    expect(languageFrames(t.sent)[1]).toMatchObject({ ttsLanguage: "af-ZA", transcriptionLanguage: "multi" });
  });

  it("lets the learner ask for a mix, and says honestly that Setswana can't be mixed", async () => {
    const { t, state } = await onCall();
    const zu = await t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, { language: "zu-ZA", mix: true });
    expect(zu.content).toContain("mix English and isiZulu");
    expect(languageFrames(t.sent)[0].transcriptionLanguage).toBe("multi");
    const tn = await t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, { language: "tn-ZA", mix: true });
    expect(tn.content).toContain("Setswana can't be mixed with English");
    expect(languageFrames(t.sent)[1].transcriptionLanguage).toBe("tn-ZA");
    expect(languageMessage(t.ctx.cfg, "tn-ZA", "multi")).toBeNull();
  });

  it("falls back to single-language listening if Twilio refuses mixed listening", async () => {
    let now = T0;
    const t = makeContext({ now: () => now });
    await t.store.createCall("c1", T0);
    await t.ctx.turn.tools!("c1", (await t.store.getCall("c1"))!, LANGUAGE_TOOL, { language: "af-ZA", mix: true });
    now += 500;
    await ws(t, REFUSED);
    expect(languageFrames(t.sent)[1]).toMatchObject({ ttsLanguage: "af-ZA", transcriptionLanguage: "af-ZA" });
    const st = await readLanguage({ cfg: t.ctx.cfg, store: t.store, now: () => now }, "c1");
    expect(st).toMatchObject({ current: "af-ZA", mix: false, attempt: 1 });
  });

  it("tells the tutor it may mix when the learner does", () => {
    expect(SYSTEM_PROMPT).toContain("when a note says the learner mixes: then mix like they do");
  });
});

describe("first words on the call (live call fix)", () => {
  it("turns echo filtering off unless ECHO_FILTER is set", () => {
    expect(conversationRelayTwiml(testConfig())).toContain('echoPromptFiltering="false"');
  });

  it("gives the tutor the spoken greeting, and says a short hello isn't garbled", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 });
    await t.store.createCall("c1", T0);
    await ws(t, { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: US_LINE });
    const carry = (await t.store.getCall("c1"))!.carry;
    expect(carry).toContain("already said this greeting aloud");
    expect(carry).toContain("What are you working on today?");
    expect(SYSTEM_PROMPT).toContain('A short "hi", "hello" or "I\'m fine" is not garbled');
  });

  it("waits for setup when the learner speaks before it has finished", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 });
    await t.store.createCall("c1", T0);
    let slept = 0;
    t.ctx.turn.sleep = async () => {
      slept++;
      // Setup finishes while the prompt waits.
      if (slept === 2) await ws(t, { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: US_LINE });
    };
    await ws(t, { type: "prompt", voicePrompt: "hi Kopallo I need help with maths", lang: "en-US", last: true });
    expect(t.logs.find((l) => l.event === "first_prompt")?.detail).toMatchObject({ setUp: true, setupWaitMs: 500 });
  });

  it("logs an empty final transcript instead of dropping it silently", async () => {
    const t = makeContext({ now: () => T0 });
    await t.store.createCall("c1", T0);
    await ws(t, { type: "prompt", voicePrompt: "  ", lang: "en-US", last: true });
    expect(t.logs.some((l) => l.event === "prompt_empty")).toBe(true);
  });

  it("tells the tutor the learner talked over the greeting, not over a reply it can't see", async () => {
    const t = makeContext({ now: () => T0 });
    await t.store.createCall("c1", T0);
    await ws(t, { type: "interrupt", utteranceUntilInterrupt: "Hi, it's Kopallo", durationUntilInterruptMs: 900 });
    const call = (await t.store.getCall("c1"))!;
    expect(call.heardNote.startsWith(GREETING_CUT)).toBe(true);
    const text = buildUserText({ ...call, pending: ["hello, I'm working on factorising"] });
    expect(text).toContain("started talking during your spoken greeting");
    expect(text).toContain("Don't ask them to repeat");
    expect(text).not.toContain("your last reply");
  });

  it("treats a REST API call from our number to /voice as the learner's call, with the language line", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 });
    const r = await handleVoice(
      t.ctx,
      twilioPost("/voice", { AccountSid: ACCOUNT_SID, CallSid: "CA7", Direction: "outbound-api", From: US_LINE, To: LEARNER }),
    );
    expect(r.body).toContain(escapeXml(" You can talk to me in English"));
    expect(r.body).toContain(`<Parameter name="${KIND_PARAM}" value="${OUTBOUND_TRY}"/>`);
    // The daily limit counts the learner's number, not ours.
    expect(t.logs.find((l) => l.event === "call_started")?.detail).toMatchObject({ outbound: true });

    await t.store.createCall("c1", T0);
    await ws(t, outboundSetup({ customParameters: { [KIND_PARAM]: OUTBOUND_TRY } }));
    const carry = (await t.store.getCall("c1"))!.carry;
    expect(carry).not.toContain("this is a callback");
    expect(carry).toContain("You can talk to me in English");
  });
});

describe("night-before quiz callback", () => {
  const key = callerKey("x".repeat(40), LEARNER);

  async function onCall(now = T0) {
    const t = makeContext({ cfg: liveConfig(), now: () => now });
    await t.store.createCall("c1", now);
    await ws(t, outboundSetup({ customParameters: { [KIND_PARAM]: OUTBOUND_TRY } }));
    const state = (await t.store.getCall("c1"))!;
    return { t, state, run: (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input) };
  }

  it("offers the night-before quiz on the US line ringing a South African phone", async () => {
    const { t } = await onCall();
    const carry = (await t.store.getCall("c1"))!.carry;
    expect(carry).toContain("call you the evening before your test and quiz you on what tripped you up");
    expect(carry).toContain("in_minutes");
  });

  it("books a quiz call in two minutes, rings from the US number, greets with the quiz and opens with it", async () => {
    const { t, run } = await onCall();
    const booked = await run(BOOK_TOOL, { in_minutes: 2, quiz: true, pick_up: "factorising: wrote (x+1)(x+6) for x^2+5x+6" });
    expect(booked.isError).toBeFalsy();
    expect(booked.content).toContain("quiz them on what tripped them up");
    const due = T0 + 2 * 60_000;
    expect(await t.store.getRecord(topicKey(key), T0 / 1000)).toMatchObject({ dueAt: due, quiz: 1 });
    const [schedule] = [...t.portLog.schedules.values()];
    expect(new Date(schedule.at as any).getTime()).toBe(due);

    const later = makeContext({ cfg: liveConfig(), now: () => due });
    Object.assign(later.store, { records: (t.store as any).records });
    const answered = await handleCallbackAnswer(
      later.ctx,
      twilioPost("/callback-answer", { AccountSid: ACCOUNT_SID, CallSid: "CA9", Direction: "outbound-api", From: US_LINE, To: LEARNER, AnsweredBy: "human" }),
    );
    expect(answered.body).toContain(escapeXml("Ready for a quick quiz on what tripped you up?"));

    await later.store.createCall("c2", due);
    await ws(later, outboundSetup({ callSid: "CA9" }), "c2");
    const note = (await later.store.getCall("c2"))!.carry;
    expect(note).toContain("this is a callback");
    expect(note).toContain("quick quiz on what they got wrong");
    expect(note).toContain("factorising: wrote (x+1)(x+6) for x^2+5x+6");
    expect(note).toContain("Ready for a quick quiz");
  });

  it("books the evening before at a chosen time, inside the calling hours", async () => {
    const { run } = await onCall();
    const ok = await run(BOOK_TOOL, { date: "2027-01-21", time: "19:00", quiz: true, pick_up: "solving 3x - 5 = 10" });
    expect(ok.isError).toBeFalsy();
    const late = await run(BOOK_TOOL, { date: "2027-01-21", time: "22:00", quiz: true, pick_up: "solving 3x - 5 = 10" });
    expect(late.isError).toBe(true);
    expect(late.content).toContain("between 7:00 and 20:00");
  });

  it("refuses an odd in_minutes", async () => {
    const { run } = await onCall();
    expect((await run(BOOK_TOOL, { in_minutes: 0 })).isError).toBe(true);
    expect((await run(BOOK_TOOL, { in_minutes: 500 })).isError).toBe(true);
  });
});

describe("teach-back", () => {
  async function onCall(withLog: boolean) {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 });
    await t.store.createCall("c1", T0);
    await ws(t, { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: US_LINE });
    const state = (await t.store.getCall("c1"))!;
    const run = (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input);
    if (withLog) await run(LOG_TOOL, { topic: "linear equations", result: "solved two" });
    return { t, state, run, key: state.callerKey! };
  }

  it("names the exact step that went wrong and asks them to redo only that step", async () => {
    const { t, run } = await onCall(false);
    const r = await run(TEACH_BACK_TOOL, { topic: "solving 3x - 5 = 10", steps: ["3x - 5 = 10", "3x = 5", "x = 5/3"] });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('the first step ("3x = 5") is where it goes wrong');
    expect(r.content).toContain("x = 5");
    expect(r.content).toContain("try just that step again");
    expect(r.content).not.toContain("study log");
    expect(t.logs.find((l) => l.event === "teach_back")?.detail).toMatchObject({ steps: 3, firstWrongStep: 1, logged: false });
  });

  it("praises the right steps before the wrong one, and logs it when they keep a study log", async () => {
    const { t, run, key } = await onCall(true);
    const r = await run(TEACH_BACK_TOOL, { topic: "factorising x^2 + 7x + 6", steps: ["x^2 + 7x + 6", "x^2 + x + 6x + 6", "x(x + 1) + 6(x + 1)", "(x + 1)(x + 7)"] });
    expect(r.content).toContain("the third step");
    expect(r.content).toContain("Their first 2 steps are right");
    expect(r.content).toContain("It's in their study log.");
    const memory = await getMemory(t.store, key, T0);
    expect(memory!.log.some((e) => e.topic === "teach-back: factorising x^2 + 7x + 6" && e.result.includes("the third step"))).toBe(true);
  });

  it("says when every step checks out", async () => {
    const { run } = await onCall(false);
    const r = await run(TEACH_BACK_TOOL, { topic: "factorising", steps: ["x^2 + 5x + 6", "x^2 + 2x + 3x + 6", "x(x + 2) + 3(x + 2)", "(x + 2)(x + 3)"] });
    expect(r.content).toContain("Every step checks out");
  });

  it("refuses a teach-back with no steps", async () => {
    const { run } = await onCall(false);
    expect((await run(TEACH_BACK_TOOL, { topic: "x", steps: ["only one"] })).isError).toBe(true);
    expect((await run(TEACH_BACK_TOOL, { steps: ["2x = 4", "x = 2"] })).isError).toBe(true);
  });
});

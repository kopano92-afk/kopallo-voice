import { describe, expect, it } from "vitest";
import twilio from "twilio";
import type { HttpEvent } from "../src/http/common";
import { handleVoice } from "../src/http/voice";
import { handleCallbackAnswer } from "../src/http/callbackAnswer";
import { GOODBYE_QUIET, handleConnectAction } from "../src/http/connectAction";
import { handleWs } from "../src/ws/handler";
import { parseJob, runJob } from "../src/jobs/photo";
import { callerKey } from "../src/callerKey";
import { escapeXml } from "../src/twilio/twiml";
import { callbackWelcome, welcomeFor } from "../src/twilio/photoWay";
import { choices, extraNames, greetingLanguageLine, languageMessage, languageName, languageNote } from "../src/features/languages";
import { firstQuietJob, runQuiet, speakingMs, MAX_WAIT_MS } from "../src/features/quiet";
import { BOOK_TOOL, CANCEL_TOOL, LANGUAGE_TOOL, languageKey, topicKey } from "../src/features/tools";
import { END_QUIET, runTurn } from "../src/tutor/turn";
import type { Job } from "../src/context";
import { ACCOUNT_SID, AUTH_TOKEN, makeContext, scriptedStream, spoken, testConfig } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
const ZA_LINE = "+27100000000";
const US_LINE = "+15550001111";
const LEARNER = "+27821234567";
const JUDGE = "+14155550123";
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

function callbackConfig(over = {}) {
  return testConfig({
    callbackLines: [ZA_LINE, US_LINE],
    schedulerRoleArn: "arn:aws:iam::123456789012:role/kopallo-scheduler",
    callbackTargetArn: "arn:aws:lambda:us-east-1:123456789012:function:kopallo-voice",
    photoTextNumbers: [US_LINE],
    memoryDays: 30,
    ...over,
  });
}

const ws = (t: ReturnType<typeof makeContext>, body: unknown, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId }, headers: {}, body: JSON.stringify(body) } as any);

const setupMsg = (msg: Record<string, string> = {}) => ({
  type: "setup",
  sessionId: "VX1",
  accountSid: ACCOUNT_SID,
  callSid: "CA1",
  from: LEARNER,
  to: ZA_LINE,
  ...msg,
});

const textReply = (text: string) => ({
  deltas: [text],
  message: { content: [{ type: "text" as const, text, citations: null }], stop_reason: "end_turn" as const },
});

const quietJobs = (jobs: Job[]) => jobs.filter((j): j is Extract<Job, { kind: "quiet" }> => j.kind === "quiet");

describe("languages", () => {
  const cfg = testConfig();

  it("offers Afrikaans, isiZulu and Setswana by default, and nothing when switched off", () => {
    expect(choices(cfg)).toEqual(["en-US", "af-ZA", "zu-ZA", "tn-ZA"]);
    expect(extraNames(cfg)).toBe("Afrikaans, isiZulu or Setswana");
    expect(languageName(cfg, "zu-ZA")).toBe("isiZulu");
    expect(languageName(cfg, "xh-ZA")).toBeNull();
    expect(choices(testConfig({ extraLanguages: [] }))).toEqual([]);
    expect(languageNote(testConfig({ extraLanguages: [] }))).toContain("English only");
    expect(languageNote(cfg)).toContain("isiXhosa");
  });

  it("names the voice and speech model in full for an extra language, and only the codes to go back", () => {
    // isiZulu listens in "multi": the code Twilio accepted on the live call (it refused "zu" and "zu-ZA").
    expect(JSON.parse(languageMessage(cfg, "zu-ZA")!)).toEqual({
      type: "language",
      ttsLanguage: "zu-ZA",
      ttsProvider: "ElevenLabs",
      voice: "ygiXC2Oa1BiHksD3WkJZ-v4",
      transcriptionLanguage: "multi",
      transcriptionProvider: "Deepgram",
      speechModel: "nova-3-general",
    });
    expect(JSON.parse(languageMessage(cfg, "zu-ZA", "multi")!).transcriptionLanguage).toBe("multi");
    expect(JSON.parse(languageMessage(cfg, "tn-ZA")!).transcriptionLanguage).toBe("tn-ZA");
    expect(JSON.parse(languageMessage(cfg, "tn-ZA", "tn")!).transcriptionLanguage).toBe("tn");
    expect(languageMessage(cfg, "tn-ZA", "multi")).toBeNull();
    expect(languageMessage(cfg, "zu-ZA", "zu-ZA")).toBeNull();
    expect(JSON.parse(languageMessage(cfg, "af-ZA", "af-ZA")!).transcriptionLanguage).toBe("af-ZA");
    expect(JSON.parse(languageMessage(cfg, "en-US")!)).toEqual({ type: "language", ttsLanguage: "en-US", transcriptionLanguage: "en-US" });
    expect(languageMessage(cfg, "xh-ZA")).toBeNull();
    expect(languageMessage(testConfig({ extraLanguages: ["af-ZA"] }), "zu-ZA")).toBeNull();
  });

  it("mentions the languages in the greeting only for South African and website callers", () => {
    expect(greetingLanguageLine(cfg, LEARNER)).toBe(" You can talk to me in English, Afrikaans, isiZulu or Setswana.");
    expect(greetingLanguageLine(cfg, "client:web-1")).not.toBe("");
    expect(greetingLanguageLine(cfg, JUDGE)).toBe("");
    expect(greetingLanguageLine(testConfig({ extraLanguages: [] }), LEARNER)).toBe("");
  });

  it("switches the call's language with the tool and remembers the choice for this call only", async () => {
    const t = makeContext({ now: () => T0 });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    const run = (input: unknown) => t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, input);

    const zu = await run({ language: "zu-ZA" });
    expect(zu.isError).toBeFalsy();
    expect(zu.content).toContain("speak isiZulu");
    expect(JSON.parse(t.sent[0].data)).toMatchObject({ type: "language", ttsLanguage: "zu-ZA", transcriptionLanguage: "multi" });
    expect(await t.store.getRecord(languageKey("c1"), T0 / 1000)).toMatchObject({ current: "zu-ZA", previous: "en-US", heard: "multi", pending: 1 });
    expect(t.logs.find((l) => l.event === "language_switch_sent")?.detail).toMatchObject({ to: "zu-ZA", transcription: "multi" });

    expect((await run({ language: "zu-ZA" })).content).toContain("already in isiZulu");
    expect(t.sent).toHaveLength(1);

    const xh = await run({ language: "xh-ZA" });
    expect(xh.isError).toBe(true);
    expect(xh.content).toContain("Afrikaans");
    expect(t.sent).toHaveLength(1);

    const back = await run({ language: "en-US" });
    expect(back.content).toContain("Switched back to English");
    expect(JSON.parse(t.sent[1].data)).toEqual({ type: "language", ttsLanguage: "en-US", transcriptionLanguage: "en-US" });
  });

  it("says honestly that the line is English only when switching is off", async () => {
    const t = makeContext({ cfg: testConfig({ extraLanguages: [] }) });
    await t.store.createCall("c1", T0);
    const r = await t.ctx.turn.tools!("c1", (await t.store.getCall("c1"))!, LANGUAGE_TOOL, { language: "af-ZA" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("English only");
    expect(t.sent).toHaveLength(0);
  });

  it("tries the fallback code once, then goes back to the old language and tells the learner", async () => {
    let now = T0;
    const t = makeContext({ now: () => now, stream: scriptedStream([textReply("Sorry, I can't switch right now.")]) });
    await t.store.createCall("c1", T0);
    const tool = async () => t.ctx.turn.tools!("c1", (await t.store.getCall("c1"))!, LANGUAGE_TOOL, { language: "tn-ZA" });
    await tool();
    expect(JSON.parse(t.sent[0].data).transcriptionLanguage).toBe("tn-ZA");
    now += 2_000;
    const error = { type: "error", description: "Invalid message received, code: 64107, type: language, error: Value of 'transcriptionLanguage' is invalid" };
    await ws(t, error);
    // First refusal: one retry with the fallback code, nothing said yet.
    expect(t.sent).toHaveLength(2);
    expect(JSON.parse(t.sent[1].data)).toMatchObject({ type: "language", ttsLanguage: "tn-ZA", transcriptionLanguage: "tn" });
    expect(t.logs.find((l) => l.event === "language_switch_retry")?.detail).toMatchObject({ to: "tn-ZA", refused: "tn-ZA", transcription: "tn" });
    expect(await t.store.getRecord(languageKey("c1"), now / 1000)).toMatchObject({ current: "tn-ZA", attempt: 1 });
    now += 1_000;
    await ws(t, error);
    expect(await t.store.getRecord(languageKey("c1"), now / 1000)).toMatchObject({ current: "en-US", failed: ["tn-ZA"] });
    expect(t.logs.find((l) => l.event === "language_switch_failed")?.detail).toMatchObject({ to: "tn-ZA", tried: ["tn-ZA", "tn"] });
    const words = spoken(t.sent).filter((f) => f.type === "text").map((f) => f.token).join("");
    expect(words).toBe("Sorry, I can't switch right now.");
    // Never tried again on this call, so Twilio never sees ten refusals in a row.
    const again = await tool();
    expect(again.isError).toBe(true);
    expect(again.content).toContain("couldn't switch to Setswana earlier");
    expect(t.sent.filter((f) => JSON.parse(f.data).type === "language")).toHaveLength(2);
  });

  it("ignores errors that aren't about a recent switch", async () => {
    let now = T0;
    const t = makeContext({ now: () => now });
    await t.store.createCall("c1", T0);
    await ws(t, { type: "error", description: "Invalid language" });
    await t.ctx.turn.tools!("c1", (await t.store.getCall("c1"))!, LANGUAGE_TOOL, { language: "af-ZA" });
    now += 60_000;
    await ws(t, { type: "error", description: "Invalid language" });
    expect(t.logs.some((l) => l.event === "language_switch_failed")).toBe(false);
  });
});

describe("language settings", () => {
  it("reads EXTRA_LANGUAGES, LANGUAGE_VOICE and QUIET_SECONDS and refuses odd values", async () => {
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
      });
      for (const k of ["EXTRA_LANGUAGES", "LANGUAGE_VOICE", "QUIET_SECONDS"]) delete process.env[k];
      const c = loadConfig();
      expect([c.extraLanguages, c.languageVoice, c.quietSeconds]).toEqual([["af-ZA", "zu-ZA"], "ygiXC2Oa1BiHksD3WkJZ-v4", 20]);
      process.env.EXTRA_LANGUAGES = "none";
      expect(loadConfig().extraLanguages).toEqual([]);
      process.env.EXTRA_LANGUAGES = "zu-ZA";
      expect(loadConfig().extraLanguages).toEqual(["zu-ZA"]);
      process.env.EXTRA_LANGUAGES = "xh-ZA";
      expect(() => loadConfig()).toThrow(/EXTRA_LANGUAGES/);
      delete process.env.EXTRA_LANGUAGES;
      process.env.LANGUAGE_VOICE = "not a voice!";
      expect(() => loadConfig()).toThrow(/LANGUAGE_VOICE/);
      process.env.LANGUAGE_VOICE = "UgBBYS2sOqTuMpoF3BR0-v4";
      expect(loadConfig().languageVoice).toBe("UgBBYS2sOqTuMpoF3BR0-v4");
      process.env.QUIET_SECONDS = "0";
      expect(loadConfig().quietSeconds).toBe(0);
      process.env.QUIET_SECONDS = "500";
      expect(() => loadConfig()).toThrow(/QUIET_SECONDS/);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe("greetings", () => {
  it("is short and warm, and ends by asking what they're working on", () => {
    const g = welcomeFor("none");
    expect(g).toBe("Hi, it's Kopallo, your AI maths homework buddy! What are you working on today?");
    expect(welcomeFor("text", " You can talk to me in English or isiZulu.")).toBe(
      "Hi, it's Kopallo, your AI maths homework buddy! You can text me a photo of your working while we talk. You can talk to me in English or isiZulu. What are you working on today?",
    );
    expect(callbackWelcome("none", true)).toBe("Hi, it's Kopallo, your AI maths buddy, calling you back as you asked! Ready to pick up where we left off?");
    expect(callbackWelcome("none", false)).toContain("What are you working on today?");
  });

  it("names the languages on a South African call but not on a US one", async () => {
    const t = makeContext();
    const za = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, CallSid: "CA1", From: LEARNER, To: ZA_LINE }));
    expect(za.body).toContain(escapeXml("Afrikaans, isiZulu or Setswana"));
    const us = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, CallSid: "CA2", From: JUDGE, To: US_LINE }));
    expect(us.body).not.toContain("isiZulu");
  });
});

describe("when the line goes quiet", () => {
  it("waits for the greeting or reply to be heard, then the quiet time; less after a cut-off", () => {
    expect(speakingMs("x".repeat(140))).toBe(10_000);
    expect(firstQuietJob(20, "c1", "t1", "reply", "x".repeat(140))).toEqual({
      kind: "quiet",
      connectionId: "c1",
      marker: "t1",
      round: 1,
      why: "reply",
      waitMs: 30_000,
    });
    expect(firstQuietJob(20, "c1", "m", "interrupt", "")!.waitMs).toBe(10_000);
    expect(firstQuietJob(4, "c1", "m", "interrupt", "")!.waitMs).toBe(5_000);
    expect(firstQuietJob(60, "c1", "t1", "reply", "x".repeat(2000))!.waitMs).toBe(MAX_WAIT_MS);
    expect(firstQuietJob(0, "c1", "t1", "reply", "hi")).toBeNull();
  });

  it("starts a wait after the greeting, after each finished reply and after an interruption", async () => {
    const t = makeContext({ stream: scriptedStream([textReply("Sure, read me the first line.")]) });
    await t.store.createCall("c1", Date.now());
    await ws(t, setupMsg());
    expect(quietJobs(t.jobs).map((j) => [j.why, j.marker])).toEqual([["greeting", ""]]);

    await ws(t, { type: "prompt", voicePrompt: "help me with fractions", last: true });
    const reply = quietJobs(t.jobs)[1];
    expect(reply.why).toBe("reply");
    expect(reply.marker).toBe((await t.store.getCall("c1"))!.activeTurn);

    await ws(t, { type: "interrupt", utteranceUntilInterrupt: "Sure", durationUntilInterruptMs: 300 });
    const cut = quietJobs(t.jobs)[2];
    expect(cut.why).toBe("interrupt");
    expect(cut.marker).toMatch(/^interrupt-/);
    expect(cut.marker).toBe((await t.store.getCall("c1"))!.activeTurn);
  });

  it("starts no waits when QUIET_SECONDS is 0", async () => {
    const t = makeContext({ cfg: testConfig({ quietSeconds: 0 }), stream: scriptedStream([textReply("Hi there.")]) });
    await t.store.createCall("c1", Date.now());
    await ws(t, setupMsg());
    await ws(t, { type: "prompt", voicePrompt: "hello", last: true });
    expect(quietJobs(t.jobs)).toEqual([]);
  });

  it("does nothing if the learner spoke, checks in once, then says goodbye", async () => {
    const t = makeContext({ stream: scriptedStream([textReply("Take your time, I'm here.")]) });
    t.ctx.turn.sleep = async () => {};
    await t.store.createCall("c1", Date.now());
    const job = firstQuietJob(20, "c1", "", "greeting", "hi")!;

    await t.store.enqueue("c1", "hello?", "t-spoke");
    expect(await runQuiet(t.ctx, job)).toBe("spoke");
    expect(t.sent).toHaveLength(0);

    // The learner's turn answers "hello?" (taking it off the queue) before the next wait.
    expect((await t.store.acquire("c1", "t-spoke", Date.now())).status).toBe("acquired");
    await t.store.release("c1", "t-spoke", {});
    const quiet = { ...job, marker: "t-spoke" };
    expect(await runQuiet(t.ctx, quiet)).toBe("checked-in");
    expect(spoken(t.sent).map((f) => f.token).join("")).toBe("Take your time, I'm here.");
    const second = quietJobs(t.jobs)[0];
    expect(second.round).toBe(2);
    expect(second.marker).toBe((await t.store.getCall("c1"))!.activeTurn);
    // The check-in note reached the tutor, but no mood hint was read from it.
    const call = (await t.store.getCall("c1"))!;
    expect(JSON.stringify(call.history)).toContain("since your greeting");

    expect(await runQuiet(t.ctx, second)).toBe("ended");
    const last = spoken(t.sent).at(-1)!;
    expect(last.type).toBe("end");
    expect(JSON.parse(last.handoffData!)).toEqual({ reason: END_QUIET });
  });

  it("stops waiting as soon as the learner speaks, so no Lambda sits idle", async () => {
    const t = makeContext();
    const naps: number[] = [];
    t.ctx.turn.sleep = async (ms) => {
      naps.push(ms);
      if (naps.length === 2) await t.store.enqueue("c1", "sorry, I was writing", "t-new");
    };
    await t.store.createCall("c1", Date.now());
    expect(await runQuiet(t.ctx, { kind: "quiet", connectionId: "c1", marker: "", round: 1, why: "reply", waitMs: 30_000 })).toBe("spoke");
    expect(naps).toEqual([2_000, 2_000]);
  });

  it("does nothing on a call that has ended", async () => {
    const t = makeContext();
    t.ctx.turn.sleep = async () => {};
    expect(await runQuiet(t.ctx, { kind: "quiet", connectionId: "gone", marker: "", round: 1, why: "reply", waitMs: 0 })).toBe("gone");
  });

  it("runs as a job, and accepts only well-formed quiet jobs", async () => {
    const good = { kind: "quiet", connectionId: "c1", marker: "t1", waitMs: 20_000, round: 1, why: "reply" };
    expect(parseJob(good)).toEqual(good);
    expect(parseJob({ ...good, waitMs: 600_000 })).toBeNull();
    expect(parseJob({ ...good, round: 3 })).toBeNull();
    expect(parseJob({ ...good, why: "nap" })).toBeNull();
    expect(parseJob({ ...good, marker: "x".repeat(200) })).toBeNull();

    const t = makeContext();
    t.ctx.turn.sleep = async () => {};
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "hi", "t-new");
    await runJob(t.ctx, parseJob(good)!);
    expect(t.sent).toHaveLength(0);
  });

  it("says goodbye when the session ended because the line went quiet", async () => {
    const t = makeContext();
    const r = await handleConnectAction(
      t.ctx,
      twilioPost("/connect-action", { AccountSid: ACCOUNT_SID, CallSid: "CA1", SessionStatus: "ended", HandoffData: JSON.stringify({ reason: END_QUIET }) }),
    );
    expect(r.body).toContain(escapeXml(GOODBYE_QUIET));
  });
});

describe("reply speed", () => {
  it("logs how long the caller waited for the first words, with no words in the log", async () => {
    let now = T0;
    const t = makeContext({
      now: () => now,
      stream: async (_params, onText) => {
        now += 300;
        onText("Great, ");
        now += 200;
        onText("what's the question?");
        return {
          id: "m",
          type: "message",
          role: "assistant",
          model: "x",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "text", text: "Great, what's the question?", citations: null }],
          stop_reason: "end_turn",
        } as any;
      },
    });
    await t.store.createCall("c1", T0);
    await t.store.enqueue("c1", "my secret maths question", "t1");
    expect(await runTurn(t.ctx.turn, "c1", "t1", T0 - 100)).toBe("answered");
    const timing = t.logs.find((l) => l.event === "turn_timing")!.detail!;
    expect(timing).toMatchObject({ outcome: "answered", waitMs: 100, aiFirstTextMs: 300, rounds: 1 });
    expect(typeof timing.firstWordsMs).toBe("number");
    expect(timing.firstWordsMs as number).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(timing)).not.toContain("secret");
    expect(JSON.stringify(timing)).not.toContain("question");
  });
});

describe("study buddy callback", () => {
  async function onCall() {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0 });
    await t.store.createCall("c1", T0);
    await ws(t, setupMsg());
    const state = (await t.store.getCall("c1"))!;
    const run = (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input);
    return { t, run };
  }
  const key = callerKey("x".repeat(40), LEARNER);
  const FOUR_PM = Date.UTC(2027, 0, 20, 14, 0);

  it("tells the tutor it can offer a study-buddy call", async () => {
    const { t } = await onCall();
    expect((await t.store.getCall("c1"))!.carry).toContain("study buddy");
  });

  it("books a call to pick up a topic, greets with it, and opens with it", async () => {
    const { t, run } = await onCall();
    const booked = await run(BOOK_TOOL, { date: "2027-01-20", time: "16:00", pick_up: "finish adding fractions with unlike denominators" });
    expect(booked.isError).toBeFalsy();
    expect(booked.content).toContain("text CANCEL");
    expect(await t.store.getRecord(topicKey(key), T0 / 1000)).toMatchObject({ topic: "finish adding fractions with unlike denominators", dueAt: FOUR_PM });

    // At four, the learner picks up.
    const later = makeContext({ cfg: callbackConfig(), now: () => FOUR_PM });
    Object.assign(later.store, { records: (t.store as any).records });
    const answered = await handleCallbackAnswer(
      later.ctx,
      twilioPost("/callback-answer", { AccountSid: ACCOUNT_SID, CallSid: "CA9", Direction: "outbound-api", From: ZA_LINE, To: LEARNER, AnsweredBy: "human" }),
    );
    expect(answered.body).toContain(escapeXml("Ready to pick up where we left off?"));

    await later.store.createCall("c2", FOUR_PM);
    await ws(later, setupMsg({ from: ZA_LINE, to: LEARNER, direction: "outbound-api" }), "c2");
    const note = (await later.store.getCall("c2"))!.carry;
    expect(note).toContain('carry on with: "finish adding fractions with unlike denominators"');
    expect(await later.store.getRecord(topicKey(key), FOUR_PM / 1000)).toBeNull();
  });

  it("refuses a pick-up note with personal details, and drops the topic when the call is cancelled", async () => {
    const { t, run } = await onCall();
    const bad = await run(BOOK_TOOL, { date: "2027-01-20", time: "16:00", pick_up: "call 0821234567 about Thandi" });
    expect(bad.isError).toBe(true);
    await run(BOOK_TOOL, { date: "2027-01-20", time: "16:00", pick_up: "long division" });
    expect(await t.store.getRecord(topicKey(key), T0 / 1000)).not.toBeNull();
    await run(CANCEL_TOOL, {});
    expect(await t.store.getRecord(topicKey(key), T0 / 1000)).toBeNull();
  });

  it("keeps the ordinary greeting for a callback with no topic", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0 });
    const answered = await handleCallbackAnswer(
      t.ctx,
      twilioPost("/callback-answer", { AccountSid: ACCOUNT_SID, CallSid: "CA9", Direction: "outbound-api", From: ZA_LINE, To: LEARNER, AnsweredBy: "human" }),
    );
    expect(answered.body).toContain(escapeXml("What are you working on today?"));
  });
});

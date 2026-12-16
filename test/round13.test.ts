import { describe, expect, it } from "vitest";
import twilio from "twilio";
import type { HttpEvent } from "../src/http/common";
import { handleConnectAction } from "../src/http/connectAction";
import { handleWs } from "../src/ws/handler";
import { parseJob } from "../src/jobs/photo";
import { runTimer } from "../src/jobs/timer";
import { photoWayFor } from "../src/twilio/photoWay";
import { greetingLanguageLine, languageNote, MULTI, tagLanguage, transcriptionsFor } from "../src/features/languages";
import { ACCEPT_AFTER_MS, handleSwitchError, listenMixedAtStart, readLanguage, sendSwitch } from "../src/features/languageSwitch";
import { heardTagKey, makeLanguageFollower, requestedLanguage } from "../src/features/languageFollow";
import { GOODBYE_NOTE, hangUpAfterGoodbye, isGoodbye } from "../src/features/goodbye";
import { learnerSpokeDuringTimer, readSeconds, sayLength, setTimer, timerKey, timerRunning, TIMER_GRACE_MS } from "../src/features/timer";
import { firstQuietJob, runQuiet } from "../src/features/quiet";
import { LANGUAGE_TOOL, TIMER_TOOL } from "../src/features/tools";
import { END_GOODBYE } from "../src/tutor/turn";
import { loadConfig } from "../src/config";
import { ACCOUNT_SID, AUTH_TOKEN, makeContext, scriptedStream, spoken, testConfig } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);
/** The default line: English, Afrikaans and isiZulu. Setswana is off until Twilio is shown to take it. */
const liveLanguages = (over = {}) => testConfig({ extraLanguages: ["af-ZA", "zu-ZA"], ...over });

function text(t: string) {
  return { deltas: t.match(/.{1,7}/gs)!, message: { content: [{ type: "text" as const, text: t, citations: null }], stop_reason: "end_turn" as const } };
}

const ws = (t: ReturnType<typeof makeContext>, body: unknown, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId }, headers: {}, body: JSON.stringify(body) } as never);

const setupFrame = (from = "+27821234567") => ({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from, to: "+12723980306" });
const languageFrames = (sent: { data: string }[]) => sent.map((s) => JSON.parse(s.data)).filter((f) => f.type === "language");
const REFUSED = { type: "error", description: "Invalid message received, code: 64107, type: language, error: Value of 'transcriptionLanguage' is invalid" };

function follower(t: ReturnType<typeof makeContext>, now: () => number) {
  return makeLanguageFollower({ cfg: t.ctx.cfg, store: t.store, tools: t.ctx.turn.tools!, now, log: (e, d) => t.logs.push({ event: e, detail: d }) });
}

describe("asking for a language by name", () => {
  it("hears a request in English, isiZulu, Afrikaans or Setswana, and not a school subject", () => {
    expect(requestedLanguage("switch to Setswana please")).toBe("tn");
    expect(requestedLanguage("can we talk in isiZulu")).toBe("zu");
    expect(requestedLanguage("ngesiZulu")).toBe("zu");
    expect(requestedLanguage("Praat Afrikaans asseblief")).toBe("af");
    expect(requestedLanguage("Afrikaans")).toBe("af");
    expect(requestedLanguage("change back to English")).toBe("en");
    expect(requestedLanguage("switch to Sesotho")).toBe("Sesotho");
    // About a subject, not a language to talk in.
    expect(requestedLanguage("I have an English test tomorrow")).toBeNull();
    expect(requestedLanguage("my Afrikaans teacher gave us homework")).toBeNull();
    expect(requestedLanguage("how do we factorise this")).toBeNull();
  });

  it("switches to isiZulu when asked in English, and then to Afrikaans when asked again", async () => {
    let now = T0;
    const t = makeContext({ cfg: liveLanguages(), now: () => now });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    const follow = follower(t, () => now);

    const zu = await follow("c1", state, "can you switch to isiZulu");
    expect(zu!.language).toBe("zu-ZA");
    expect(zu!.note).toContain("asked to talk in isiZulu, so Kopallo has switched the call to isiZulu");
    expect(languageFrames(t.sent)[0]).toMatchObject({ ttsLanguage: "zu-ZA", transcriptionLanguage: MULTI });

    // Said in English, the second request still wins: the English words don't pull the call back to English.
    now += ACCEPT_AFTER_MS + 1_000;
    const af = await follow("c1", state, "okay now switch to Afrikaans");
    expect(af!.language).toBe("af-ZA");
    expect(languageFrames(t.sent)[1]).toMatchObject({ ttsLanguage: "af-ZA", transcriptionLanguage: MULTI });

    now += ACCEPT_AFTER_MS + 1_000;
    const en = await follow("c1", state, "back to English please");
    expect(en!.language).toBe("en-US");
    expect(languageFrames(t.sent)[2]).toMatchObject({ ttsLanguage: "en-US" });
    expect(t.logs.filter((l) => l.event === "language_followed").map((l) => l.detail!.to)).toEqual(["zu-ZA", "af-ZA", "en-US"]);
  });

  it("never offers Setswana by default, and says kindly that it isn't available when asked", async () => {
    const cfg = liveLanguages();
    expect(greetingLanguageLine(cfg, "+27821234567")).toContain("English, Afrikaans or isiZulu");
    expect(greetingLanguageLine(cfg, "+27821234567")).not.toContain("Setswana");
    const note = languageNote(cfg);
    expect(note).toContain("Setswana");
    expect(note).toContain("never offer them");

    const t = makeContext({ cfg, now: () => T0 });
    await t.store.createCall("c1", T0);
    const turn = await follower(t, () => T0)("c1", (await t.store.getCall("c1"))!, "switch to Setswana");
    expect(turn!.language).toBe("en-US");
    expect(turn!.note).toContain("can't speak yet");
    expect(turn!.note).toContain("offer English, Afrikaans, isiZulu");
    expect(t.sent).toHaveLength(0);
    expect(t.logs.find((l) => l.event === "language_request_unavailable")?.detail).toMatchObject({ asked: "Setswana" });
  });

  it("follows the language Twilio heard when the words alone don't say", async () => {
    const now = T0;
    const t = makeContext({ cfg: liveLanguages({ listenMixed: true }), now: () => now });
    await t.store.createCall("c1", T0);
    await listenMixedAtStart({ cfg: t.ctx.cfg, store: t.store, send: t.ctx.turn.send, now: () => now, log: () => undefined }, "c1");
    expect(tagLanguage("zu")).toBe("zu");
    expect(tagLanguage("af-ZA")).toBe("af");
    expect(tagLanguage("fr")).toBeNull();
    await t.store.putRecord(heardTagKey("c1"), { lang: "zu" }, Math.floor(now / 1000) + 600);
    const turn = await follower(t, () => now)("c1", (await t.store.getCall("c1"))!, "uthisha uthe sizoqala kusasa");
    expect(turn!.language).toBe("zu-ZA");
  });
});

describe("mixed listening from the first word", () => {
  const deps = (t: ReturnType<typeof makeContext>, now: () => number) => ({ cfg: t.ctx.cfg, store: t.store, send: t.ctx.turn.send, now, log: (e: string, d?: Record<string, unknown>) => t.logs.push({ event: e, detail: d }) });

  it("starts each new call listening for English, isiZulu and Afrikaans together", async () => {
    const t = makeContext({ cfg: liveLanguages({ listenMixed: true }) });
    await t.store.createCall("c1", Date.now());
    await ws(t, setupFrame());
    expect(languageFrames(t.sent)).toEqual([{ type: "language", transcriptionLanguage: MULTI, transcriptionProvider: "Deepgram", speechModel: "nova-3-general" }]);
    expect(t.logs.some((l) => l.event === "language_listen_mixed_sent")).toBe(true);
    // English answers in mixed mode too.
    expect(transcriptionsFor(t.ctx.cfg, "en-US")).toEqual([MULTI, "en-US"]);
  });

  it("is off with LISTEN_MIXED=false, or when the line has no language that mixes", async () => {
    for (const cfg of [liveLanguages({ listenMixed: false }), testConfig({ listenMixed: true, extraLanguages: ["tn-ZA"] })]) {
      const t = makeContext({ cfg });
      await t.store.createCall("c1", Date.now());
      await ws(t, setupFrame());
      expect(languageFrames(t.sent)).toEqual([]);
    }
  });

  it("carries on quietly in English if Twilio refuses mixed listening, and never asks for it again", async () => {
    let now = T0;
    const t = makeContext({ cfg: liveLanguages({ listenMixed: true }), now: () => now });
    await t.store.createCall("c1", T0);
    await listenMixedAtStart(deps(t, () => now), "c1");
    now += 500;
    expect(await handleSwitchError(deps(t, () => now), "c1", REFUSED.description)).toBe("quiet");
    const st = await readLanguage(deps(t, () => now), "c1");
    expect(st).toMatchObject({ current: "en-US", pending: false, failed: [MULTI] });
    // isiZulu has no other code, so it can't be tried; Afrikaans tries its own code only.
    expect(await sendSwitch(deps(t, () => now), "c1", "zu-ZA")).toBe("unavailable");
    expect(await sendSwitch(deps(t, () => now), "c1", "af-ZA")).toBe("sent");
    expect(languageFrames(t.sent).at(-1)).toMatchObject({ ttsLanguage: "af-ZA", transcriptionLanguage: "af-ZA" });
    expect(t.logs.some((l) => l.event === "language_switch_failed")).toBe(false);
  });

  it("leaves a switch that already worked alone when a late error comes", async () => {
    let now = T0;
    const t = makeContext({ cfg: liveLanguages(), now: () => now });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    await t.ctx.turn.tools!("c1", state, LANGUAGE_TOOL, { language: "zu-ZA" });
    now += ACCEPT_AFTER_MS + 1_000;
    await follower(t, () => now)("c1", state, "yebo");
    now += 1_000;
    expect(await handleSwitchError(deps(t, () => now), "c1", REFUSED.description)).toBe("ignored");
    expect((await readLanguage(deps(t, () => now), "c1")).current).toBe("zu-ZA");
  });
});

describe("hanging up after a goodbye", () => {
  it("knows a goodbye from a learner who isn't finished", () => {
    for (const line of ["bye", "Okay bye!", "thanks, goodbye", "I have to go now", "that's all for today, thank you", "sharp sharp", "Totsiens", "sala kahle", "I'm done for tonight"]) {
      expect(isGoodbye(line), line).toBe(true);
    }
    for (const line of ["bye, but how do I do number 3", "wait before you go", "that's it", "I'm done with question 2", "goodbye is spelt how?", "can you explain it again then bye", ""]) {
      expect(isGoodbye(line), line).toBe(false);
    }
  });

  async function callWithHistory(reply: string) {
    const t = makeContext({ stream: scriptedStream([text("Great work today."), text(reply)]) });
    t.ctx.turn.sleep = async () => {};
    await t.store.createCall("c1", Date.now());
    await ws(t, setupFrame());
    await ws(t, { type: "prompt", voicePrompt: "I got x equals 3", last: true });
    t.sent.length = 0;
    return t;
  }

  it("says a short wrap-up, then ends the session with the goodbye reason", async () => {
    const t = await callWithHistory("You factorised that well. Next, practise the difference of squares. Bye!");
    await ws(t, { type: "prompt", voicePrompt: "okay thanks, bye", last: true });
    const call = (await t.store.getCall("c1"))!;
    // Since round 15 the wrap-up is a fixed line (no AI call), so it works when every AI is busy.
    expect(JSON.stringify(call.history)).toContain("Okay, bye for now!");
    expect(t.logs.some((l) => l.event === "goodbye_heard")).toBe(true);
    const frames = spoken(t.sent);
    const end = frames.find((f) => f.type === "end");
    expect(JSON.parse(end!.handoffData!)).toEqual({ reason: END_GOODBYE });
    expect(t.logs.some((l) => l.event === "call_goodbye_end")).toBe(true);
    // The goodbye note is the tutor's to read, not part of what was said.
    expect(frames.filter((f) => f.type === "text").map((f) => f.token).join("")).not.toContain("Kopallo note");
  });

  it("stays on the line if the learner speaks again before it hangs up", async () => {
    const t = makeContext();
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "bye", "t1");
    await t.store.enqueue("c1", GOODBYE_NOTE, "t1");
    // A newer turn: the learner said something after the goodbye.
    await t.store.enqueue("c1", "oh wait, one more thing", "t2");
    t.ctx.turn.sleep = async () => {};
    expect(await hangUpAfterGoodbye(t.ctx, "c1", "t1")).toBe("spoke");
    expect(spoken(t.sent).some((f) => f.type === "end")).toBe(false);
  });

  it("hangs up without a long goodbye from Twilio when the session ends this way", async () => {
    const t = makeContext();
    const params = { AccountSid: ACCOUNT_SID, CallSid: "CA1", SessionStatus: "ended", HandoffData: JSON.stringify({ reason: END_GOODBYE }) };
    const signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, BASE + "/connect-action", params);
    const event = {
      version: "2.0",
      routeKey: "$default",
      rawPath: "/connect-action",
      rawQueryString: "",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
      body: Buffer.from(new URLSearchParams(params).toString()).toString("base64"),
      isBase64Encoded: true,
      requestContext: { http: { method: "POST", path: "/connect-action", sourceIp: "198.51.100.7" } },
    } as unknown as HttpEvent;
    const r = await handleConnectAction(t.ctx, event);
    expect(r.body).toContain("<Hangup/>");
    expect(r.body).not.toContain("<Say");
  });
});

describe("photos", () => {
  it("offers texting a photo only to US and Canadian phones", () => {
    const cfg = testConfig({ photoTextNumbers: null, photoTextFrom: ["+1"] });
    expect(photoWayFor(cfg, "+15551234567", "+12723980306")).toBe("text");
    expect(photoWayFor(cfg, "+27821234567", "+12723980306")).toBe("none");
    expect(photoWayFor(cfg, "client:web-abc", "+12723980306")).toBe("web");
  });

  it("defaults to +1 only, with mixed listening on", () => {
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
      for (const k of ["PHOTO_TEXT_FROM", "LISTEN_MIXED", "EXTRA_LANGUAGES"]) delete process.env[k];
      const c = loadConfig();
      expect([c.photoTextFrom, c.listenMixed, c.extraLanguages]).toEqual([["+1"], true, ["af-ZA", "zu-ZA"]]);
      process.env.LISTEN_MIXED = "false";
      expect(loadConfig().listenMixed).toBe(false);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe("thinking timer", () => {
  it("takes 20 seconds to 10 minutes, and says the length the way people do", () => {
    expect(readSeconds(120)).toBe(120);
    expect(readSeconds(19)).toBeNull();
    expect(readSeconds(601)).toBeNull();
    expect(readSeconds("120")).toBeNull();
    expect(sayLength(45)).toBe("45 seconds");
    expect(sayLength(60)).toBe("1 minute");
    expect(sayLength(90)).toBe("1 and a half minutes");
    expect(sayLength(120)).toBe("2 minutes");
    expect(sayLength(150)).toBe("2 and a half minutes");
  });

  it("sets a timer from the tool, starts the background run and keeps the quiet check silent", async () => {
    let now = T0;
    const t = makeContext({ now: () => now });
    await t.store.createCall("c1", T0);
    const state = (await t.store.getCall("c1"))!;
    const r = await t.ctx.turn.tools!("c1", state, TIMER_TOOL, { seconds: 120 });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("Timer set for 2 minutes");
    expect(t.logs.find((l) => l.event === "timer_set")?.detail).toMatchObject({ seconds: 120 });
    expect(await timerRunning(t.store, "c1", now)).toBe(true);

    const job = firstQuietJob(20, "c1", "", "greeting", "")!;
    expect(await runQuiet({ ...t.ctx, turn: { ...t.ctx.turn, sleep: async () => {} } }, job)).toBe("timer");
    const bad = await t.ctx.turn.tools!("c1", state, TIMER_TOOL, { seconds: 5 });
    expect(bad.content).toContain("Give seconds from 20 to 600");
  });

  it("ends the timer when the learner speaks up after the first few seconds", async () => {
    const t = makeContext();
    const deps = { store: t.store, now: () => T0, newId: () => "tm1", log: () => undefined, startJob: async () => {}, maxCallSeconds: 1800 };
    await setTimer(deps, "c1", 120);
    await learnerSpokeDuringTimer(t.store, "c1", T0 + 3_000, () => undefined);
    expect(await timerRunning(t.store, "c1", T0 + 3_000)).toBe(true);
    const logs: string[] = [];
    await learnerSpokeDuringTimer(t.store, "c1", T0 + TIMER_GRACE_MS + 1_000, (e) => logs.push(e));
    expect(await timerRunning(t.store, "c1", T0 + TIMER_GRACE_MS + 1_000)).toBe(false);
    expect(logs).toEqual(["timer_cancelled"]);
  });

  it("drops the timer if the background run can't start", async () => {
    const t = makeContext();
    const logs: string[] = [];
    const deps = { store: t.store, now: () => T0, newId: () => "tm1", log: (e: string) => logs.push(e), startJob: async () => { throw new Error("denied"); }, maxCallSeconds: 1800 };
    expect(await setTimer(deps, "c1", 60)).toEqual({ ok: false, reason: "failed" });
    expect(await t.store.getRecord(timerKey("c1"), Math.floor(T0 / 1000))).toBeNull();
    expect(logs).toEqual(["timer_failed"]);
  });

  it("checks back in when time is up, and hands a long timer to a fresh run", async () => {
    let now = T0;
    const t = makeContext({ now: () => now, stream: scriptedStream([text("Time's up! What have you got so far?")]) });
    t.ctx.turn.sleep = async (ms) => {
      now += ms;
    };
    await t.store.createCall("c1", T0);
    const deps = { store: t.store, now: () => now, newId: () => "tm1", log: () => undefined, startJob: async () => {}, maxCallSeconds: 1800 };

    await setTimer(deps, "c1", 300);
    expect(await runTimer(t.ctx, { kind: "timer", connectionId: "c1", id: "tm1" })).toBe("chained");
    expect(t.jobs.at(-1)).toEqual({ kind: "timer", connectionId: "c1", id: "tm1" });

    now = T0 + 300_000;
    expect(await runTimer(t.ctx, { kind: "timer", connectionId: "c1", id: "tm1" })).toBe("time-up");
    expect(JSON.stringify((await t.store.getCall("c1"))!.history)).toContain("5 minutes the learner asked for are up");
    expect(spoken(t.sent).map((f) => f.token ?? "").join("")).toContain("Time's up");
    // A run for a timer that was replaced or cancelled does nothing.
    expect(await runTimer(t.ctx, { kind: "timer", connectionId: "c1", id: "old" })).toBe("cancelled");
  });

  it("accepts timer jobs in the background runner, and only with a safe id", () => {
    expect(parseJob({ kind: "timer", connectionId: "c1", id: "id-3" })).toEqual({ kind: "timer", connectionId: "c1", id: "id-3" });
    expect(parseJob({ kind: "timer", connectionId: "c1", id: "../x" })).toBeNull();
  });
});

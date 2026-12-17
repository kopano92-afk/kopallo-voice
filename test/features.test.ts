import { describe, expect, it } from "vitest";
import twilio from "twilio";
import type { HttpEvent } from "../src/http/common";
import { handleVoice } from "../src/http/voice";
import { handleSms } from "../src/http/sms";
import { handleCallbackAnswer } from "../src/http/callbackAnswer";
import { handleWs } from "../src/ws/handler";
import { parseJob, runJob } from "../src/jobs/photo";
import { callerKey } from "../src/callerKey";
import { seal, unseal } from "../src/crypto/seal";
import { reachable } from "../src/features/reach";
import { localToMs, sayWhen } from "../src/features/localTime";
import { cleanNote } from "../src/features/memory";
import { timeProblem } from "../src/features/callbacks";
import { BOOK_TOOL, CANCEL_TOOL, FORGET_TOOL, RECAP_TOOL, REMEMBER_TOOL } from "../src/features/tools";
import { toRequest } from "../src/tutor/bookingReader";
import { buildParams } from "../src/tutor/turn";
import { ACCOUNT_SID, AUTH_TOKEN, makeContext, testConfig } from "./fakes";
import type { BookingRequest } from "../src/tutor/bookingReader";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";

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

const ZA_LINE = "+27100000000";
const US_LINE = "+15550001111";
const LEARNER = "+27821234567";
const JUDGE = "+14155550123";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);

function callbackConfig(over = {}) {
  return testConfig({
    callbackLines: [ZA_LINE, US_LINE],
    missedCallLines: [ZA_LINE],
    schedulerRoleArn: "arn:aws:iam::123456789012:role/kopallo-scheduler",
    callbackTargetArn: "arn:aws:lambda:us-east-1:123456789012:function:kopallo-voice",
    photoTextNumbers: [US_LINE],
    memoryDays: 30,
    recapFrom: US_LINE,
    ...over,
  });
}

function setup(t: ReturnType<typeof makeContext>, connectionId: string, msg: Record<string, string>) {
  return handleWs(t.ctx, {
    requestContext: { routeKey: "$default", connectionId },
    headers: {},
    body: JSON.stringify({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", ...msg }),
  } as any);
}

describe("numbers, time and sealing", () => {
  it("reaches SA mobiles and US numbers, never landlines, islands or premium lines", () => {
    const c = ["+27", "+1"];
    expect(reachable("+27821234567", c)).toBe(true);
    expect(reachable("+27611234567", c)).toBe(true);
    expect(reachable("+27111234567", c)).toBe(false); // Johannesburg landline
    expect(reachable("+27861234567", c)).toBe(false); // share-call line
    expect(reachable("+14155550123", c)).toBe(true);
    expect(reachable("+18765550123", c)).toBe(false); // Jamaica
    expect(reachable("+19005550123", c)).toBe(false); // premium
    expect(reachable("+447700900123", c)).toBe(false); // country not listed
    expect(reachable("client:web-1", c)).toBe(false);
  });

  it("turns a wall-clock time into the right moment", () => {
    expect(localToMs("2027-01-20", "16:00", "Africa/Johannesburg")).toBe(Date.UTC(2027, 0, 20, 14, 0));
    expect(localToMs("2027-07-01", "16:00", "America/New_York")).toBe(Date.UTC(2027, 6, 1, 20, 0)); // EDT
    expect(localToMs("2027-01-01", "16:00", "America/New_York")).toBe(Date.UTC(2027, 0, 1, 21, 0)); // EST
    expect(localToMs("2027-02-30", "16:00", "Africa/Johannesburg")).toBeNull();
    expect(localToMs("tomorrow", "4pm", "Africa/Johannesburg")).toBeNull();
    expect(sayWhen(Date.UTC(2027, 0, 21, 14, 0), "Africa/Johannesburg")).toBe("Thursday 21 January at 16:00");
  });

  it("books only within the hours and days allowed, except straight away", () => {
    const cfg = testConfig();
    const z = "Africa/Johannesburg";
    expect(timeProblem(cfg, T0 + 5 * 60_000, T0, z)).toBeNull();
    expect(timeProblem(cfg, T0 - 1, T0, z)).toBe("too-soon");
    expect(timeProblem(cfg, Date.UTC(2027, 0, 20, 19, 30), T0, z)).toBe("outside-hours"); // 21:30
    expect(timeProblem(cfg, Date.UTC(2027, 0, 20, 18, 0), T0, z)).toBeNull(); // 20:00 on the dot
    expect(timeProblem(cfg, Date.UTC(2027, 1, 20, 10, 0), T0, z)).toBe("too-far");
    // A call within 15 minutes is fine at night: the learner is clearly awake.
    const late = Date.UTC(2027, 0, 20, 21, 0);
    expect(timeProblem(cfg, late + 5 * 60_000, late, z)).toBeNull();
  });

  it("seals numbers so only this secret opens them", () => {
    const s = seal("x".repeat(40), LEARNER);
    expect(s).not.toContain("821234567");
    expect(unseal("x".repeat(40), s)).toBe(LEARNER);
    expect(unseal("y".repeat(40), s)).toBeNull();
    expect(unseal("x".repeat(40), s.slice(0, -2) + "AA")).toBeNull();
  });
});

describe("missed-call callback", () => {
  it("rejects the call, then rings back five minutes later, once", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0 });
    const ring = () => handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, CallSid: "CA1", From: LEARNER, To: ZA_LINE }));
    const res = await ring();
    expect(res.body).toContain('<Reject reason="busy"/>');
    expect(t.portLog.schedules.size).toBe(1);
    const [name, s] = [...t.portLog.schedules][0];
    expect(name).toMatch(/^kopallo-cb-/);
    expect(s.at.getTime()).toBe(T0 + 300_000);
    expect(s.job.kind).toBe("callback");

    // Ringing again while the callback waits books nothing new.
    expect((await ring()).body).toContain("<Reject");
    expect(t.portLog.schedules.size).toBe(1);

    // No number is stored in clear.
    expect(JSON.stringify([...t.store.records])).not.toContain("821234567");

    await runJob(t.ctx, s.job);
    expect(t.portLog.calls).toEqual([{ to: LEARNER, from: ZA_LINE }]);
    await runJob(t.ctx, s.job); // a repeat delivery rings nobody
    expect(t.portLog.calls).toHaveLength(1);
  });

  it("answers normally when Kopallo can't ring the caller back", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0 });
    const landline = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+27111234567", To: ZA_LINE }));
    expect(landline.body).toContain("<ConversationRelay");
    expect(t.portLog.schedules.size).toBe(0);
  });

  it("answers normally once a caller reaches the daily callback limit", async () => {
    const t = makeContext({ cfg: callbackConfig({ maxCallbacksPerCallerPerDay: 1 }), now: () => T0 });
    const ring = () => handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: LEARNER, To: ZA_LINE }));
    expect((await ring()).body).toContain("<Reject");
    await runJob(t.ctx, [...t.portLog.schedules.values()][0].job);
    expect((await ring()).body).toContain("<ConversationRelay");
  });

  it("leaves the US line answering as usual", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0 });
    const res = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: JUDGE, To: US_LINE }));
    expect(res.body).toContain("<ConversationRelay");
  });

  it("accepts only callback jobs with a plain id", () => {
    expect(parseJob({ kind: "callback", id: "abc-123" })).toEqual({ kind: "callback", id: "abc-123" });
    expect(parseJob({ kind: "callback", id: "../x" })).toBeNull();
    expect(parseJob({ kind: "callback" })).toBeNull();
  });
});

describe("answering a callback", () => {
  const answer = (t: ReturnType<typeof makeContext>, extra: Record<string, string>) =>
    handleCallbackAnswer(
      t.ctx,
      twilioPost("/callback-answer", { AccountSid: ACCOUNT_SID, CallSid: "CA9", Direction: "outbound-api", From: ZA_LINE, To: LEARNER, ...extra }),
    );

  it("hangs up on an answering machine and talks to a person", async () => {
    const t = makeContext({ cfg: callbackConfig() });
    expect((await answer(t, { AnsweredBy: "machine_start" })).body).toContain("<Hangup/>");
    const human = await answer(t, { AnsweredBy: "human" });
    expect(human.body).toContain("<ConversationRelay");
    expect(human.body).toContain("calling you back");
    expect((await answer(t, { Direction: "inbound" })).body).toContain("<Hangup/>");
  });

  it("tells the tutor on setup that this is a callback, with the learner as the one called", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0 });
    await t.store.createCall("c1", T0);
    await setup(t, "c1", { from: ZA_LINE, to: LEARNER, direction: "outbound-api" });
    const call = (await t.store.getCall("c1"))!;
    expect(call.callerKey).toBe(callerKey("x".repeat(40), LEARNER));
    expect(call.line).toBe(ZA_LINE);
    expect(unseal("x".repeat(40), call.learnerSealed!)).toBe(LEARNER);
    expect(call.carry).toContain("this is a callback");
    expect(call.carry).toContain("Wednesday 20 January 2027, 10:00");
  });
});

describe("tutor tools", () => {
  async function onCall(cfg = callbackConfig(), learner = LEARNER, line = ZA_LINE) {
    const t = makeContext({ cfg, now: () => T0 });
    await t.store.createCall("c1", T0);
    await setup(t, "c1", { from: learner, to: line });
    const state = (await t.store.getCall("c1"))!;
    const run = (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input);
    return { t, state, run };
  }

  it("lists every tool on every call, so the request never changes", () => {
    const names = buildParams(testConfig() as any, [{ role: "user", content: "hi" }], true).tools!.map((x) => (x as { name: string }).name);
    expect(names).toEqual([
      "check_working",
      BOOK_TOOL,
      "switch_language",
      "teach_back",
      "cancel_callback",
      REMEMBER_TOOL,
      FORGET_TOOL,
      RECAP_TOOL,
      "add_to_study_log",
      "read_study_log",
      "file_report",
      "set_timer",
      "practice_questions",
      "past_paper",
      "study_pdf",
      "check_report",
    ]);
  });

  it("books, moves and cancels a callback the learner asked for", async () => {
    const { t, run } = await onCall();
    const late = await run(BOOK_TOOL, { date: "2027-01-20", time: "22:00" });
    expect(late.isError).toBe(true);
    expect(late.content).toContain("between 7:00 and 20:00");

    const ok = await run(BOOK_TOOL, { date: "2027-01-21", time: "16:00" });
    expect(ok.isError).toBeUndefined();
    expect(ok.content).toContain("Thursday 21 January at 16:00");
    expect([...t.portLog.schedules.values()][0].at.getTime()).toBe(Date.UTC(2027, 0, 21, 14, 0));

    await run(BOOK_TOOL, { date: "2027-01-22", time: "16:00" }); // moving it replaces the first
    expect(t.portLog.schedules.size).toBe(1);
    expect(t.portLog.deleted).toHaveLength(1);

    expect((await run(CANCEL_TOOL, {})).content).toContain("Cancelled");
    expect(t.portLog.schedules.size).toBe(0);
    expect((await run(BOOK_TOOL, { date: "soon", time: "4" })).content).toContain("INVALID_INPUT");
  });

  it("says callbacks aren't available on a website call", async () => {
    const { run } = await onCall(callbackConfig(), "client:web-0123456789abcdef", "");
    expect((await run(BOOK_TOOL, { date: "2027-01-21", time: "16:00" })).isError).toBe(true);
    expect((await run(REMEMBER_TOOL, { mistake: "sign error", practise: "3x - 5 = 10" })).isError).toBe(true);
  });

  it("remembers a mistake for the next call, and forgets on request", async () => {
    const { t, run } = await onCall();
    const saved = await run(REMEMBER_TOOL, { mistake: "Forgot to change the sign when moving -5", practise: "Solve 3x - 5 = 10" });
    expect(saved.content).toContain("Saved for 30 days");
    expect((await run(REMEMBER_TOOL, { mistake: "call me on 082 123 4567", practise: "x" })).isError).toBe(true);

    await t.store.createCall("c2", T0);
    await setup(t, "c2", { from: LEARNER, to: ZA_LINE, callSid: "CA2" });
    expect((await t.store.getCall("c2"))!.carry).toContain("Forgot to change the sign when moving -5 Practise: Solve 3x - 5 = 10");
    // Only a hash of the number keys the notes.
    expect([...t.store.records.keys()].join()).not.toContain("821234567");

    await run(BOOK_TOOL, { date: "2027-01-21", time: "16:00" });
    expect((await run(FORGET_TOOL, {})).content).toContain("no longer keeps");
    expect(t.store.records.size).toBe(0);
    expect(t.portLog.schedules.size).toBe(0);
  });

  it("texts the agreed recap once, after the call ends", async () => {
    const { t, run } = await onCall(callbackConfig(), JUDGE, US_LINE);
    expect((await run(RECAP_TOOL, { mistake: "Divide both sides by 2", practice_question: "Solve 2x + 5 = 17" })).content).toContain("Saved");
    expect((await run(RECAP_TOOL, { mistake: "Ünicode", practice_question: "Solve" })).isError).toBe(true);
    await handleWs(t.ctx, { requestContext: { routeKey: "$disconnect", connectionId: "c1" } } as any);
    expect(t.portLog.texts).toEqual([{ to: JUDGE, from: US_LINE, body: "Kopallo recap: Divide both sides by 2. Try this: Solve 2x + 5 = 17" }]);
    expect(await t.store.getCall("c1")).toBeNull();
  });

  it("offers no recap where texts are off or the number can't get them", async () => {
    const off = await onCall(callbackConfig({ recapFrom: null }));
    expect((await off.run(RECAP_TOOL, { mistake: "a", practice_question: "b" })).isError).toBe(true);
    expect(off.state.carry).toContain("texting a recap is not available");
  });
});

describe("booking a call by text", () => {
  const text = (t: ReturnType<typeof makeContext>, body: string, from = JUDGE) =>
    handleSms(t.ctx, twilioPost("/sms", { AccountSid: ACCOUNT_SID, From: from, To: US_LINE, Body: body, NumMedia: "0" }));

  it("books a call a few minutes from now and replies", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0, booking: { action: "call", when: "soon", minutesFromNow: 10 } });
    const res = await text(t, "call me in 10 minutes");
    expect(res.body).toContain("<Message>Kopallo will phone you in about 10 minutes.");
    const s = [...t.portLog.schedules.values()][0];
    expect(s.at.getTime()).toBe(T0 + 600_000);
    await runJob(t.ctx, s.job);
    expect(t.portLog.calls).toEqual([{ to: JUDGE, from: US_LINE }]);
  });

  it("books a day and time in the texter's own time zone", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0, booking: { action: "call", when: "at", date: "2027-01-21", time: "16:00" } });
    const res = await text(t, "call me tomorrow at 4pm");
    expect(res.body).toContain("Thursday 21 January at 16:00");
    expect([...t.portLog.schedules.values()][0].at.getTime()).toBe(Date.UTC(2027, 0, 21, 21, 0)); // 16:00 EST
  });

  it("cancels on request, and quietly on Twilio's opt-out words", async () => {
    const t = makeContext({ cfg: callbackConfig(), now: () => T0, booking: { action: "call", when: "soon", minutesFromNow: 10 } });
    await text(t, "call me in 10");
    const stop = await text(t, "STOP");
    expect(stop.body).not.toContain("<Message>");
    expect(t.portLog.schedules.size).toBe(0);
  });

  it("replies with help to anything else, up to a daily limit", async () => {
    const t = makeContext({ cfg: callbackConfig({ maxTextRepliesPerCallerPerDay: 1 }), now: () => T0 });
    expect((await text(t, "hello")).body).toContain("call me in 10 minutes");
    expect((await text(t, "hello")).body).not.toContain("<Message>");
  });

  it("stays silent when callbacks are off", async () => {
    const t = makeContext({ now: () => T0, booking: { action: "call", when: "soon", minutesFromNow: 0 } });
    expect((await text(t, "call me now")).body).not.toContain("<Message>");
  });

  it("reads only well-formed answers from Claude", () => {
    const r = (p: Record<string, unknown>): BookingRequest => toRequest(p);
    expect(r({ action: "call", when: "soon", minutes_from_now: 0 })).toEqual({ action: "call", when: "soon", minutesFromNow: 0 });
    expect(r({ action: "call", when: "soon", minutes_from_now: 99999 })).toEqual({ action: "other" });
    expect(r({ action: "call", when: "at", date: "2027-01-21", time: "16:00" })).toMatchObject({ when: "at" });
    expect(r({ action: "delete everything" })).toEqual({ action: "other" });
  });
});

describe("safe notes", () => {
  it("keeps short maths notes and drops numbers, links and emails", () => {
    expect(cleanNote("Solve 2x + 5 = 17")).toBe("Solve 2x + 5 = 17");
    expect(cleanNote("my number is 0821234567")).toBeNull();
    expect(cleanNote("see www.example.com")).toBeNull();
    expect(cleanNote("a@b")).toBeNull();
    expect(cleanNote("x".repeat(200))).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import twilio from "twilio";
import type { HttpEvent } from "../src/http/common";
import { handleWs } from "../src/ws/handler";
import { handleCallbackAnswer } from "../src/http/callbackAnswer";
import { callerKey } from "../src/callerKey";
import { callbackPlan, cancelCallback, checkKey, plannedCheck, runCallback, scheduleName } from "../src/features/callbacks";
import { checkHangKey } from "../src/features/checkBack";
import { hangUpForCheckBack } from "../src/features/goodbye";
import {
  answersText,
  lastDigits,
  minutesFor,
  practiceKey,
  questionsText,
  readSet,
  readSetInput,
  saveSet,
  type PracticeSet,
} from "../src/features/practice";
import { FORGET_TOOL, PRACTICE_TOOL, TIMER_TOOL } from "../src/features/tools";
import { callbackWelcome } from "../src/twilio/photoWay";
import { END_GOODBYE } from "../src/tutor/turn";
import { loadConfig } from "../src/config";
import { ACCOUNT_SID, AUTH_TOKEN, makeContext, scriptedStream, spoken, testConfig } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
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

const ws = (t: ReturnType<typeof makeContext>, body: unknown, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId }, headers: {}, body: JSON.stringify(body) } as never);
const setupFrame = (over: Record<string, string> = {}) => ({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: LINE, ...over });

async function onCall(cfg = liveConfig(), now = () => T0) {
  const t = makeContext({ cfg, now });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", now());
  await ws(t, setupFrame());
  const state = (await t.store.getCall("c1"))!;
  const run = (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input);
  return { t, state, run };
}

const TEN = [
  { q: "Solve 2x + 5 = 17", a: "x = 6" },
  { q: "Solve 3x - 4 = 11", a: "x = 5" },
  { q: "Solve 5x = 20", a: "x = 4" },
  { q: "Solve x + 9 = 14", a: "x = 5" },
  { q: "Solve 4x + 2 = 18", a: "x = 4" },
  { q: "Solve 7x - 7 = 21", a: "x = 4" },
  { q: "Solve 2x = 18", a: "x = 9" },
  { q: "Solve x - 3 = 10", a: "x = 13" },
  { q: "Solve 6x + 1 = 25", a: "x = 4" },
  { q: "Solve 3x + 3 = 30", a: "x = 9" },
];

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
    requestContext: { http: { method: "POST", path, sourceIp: "198.51.100.7" } },
  } as unknown as HttpEvent;
}

describe("practice questions", () => {
  it("reads one or two questions aloud, keeps the answers for marking, and texts nothing", async () => {
    const { t, run } = await onCall();
    const r = await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 2) });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("Read them aloud one at a time");
    expect(r.content).toContain("1) Solve 2x + 5 = 17 2) Solve 3x - 4 = 11");
    expect(r.content).toContain("never say an answer before they try");
    expect(r.content).toContain("Solve 2x + 5 = 17 -> x = 6");
    expect(r.content).toContain("call you back in 3 minutes");
    expect(t.portLog.texts).toHaveLength(0);
    expect((await readSet(t.store, KEY, T0))!.items).toHaveLength(2);
  });

  it("leaves off any question whose answer the maths checker doesn't confirm", async () => {
    const { t, run } = await onCall();
    const r = await run(PRACTICE_TOOL, { topic: "solving for x", questions: [TEN[0], { q: "Solve 3x - 4 = 11", a: "x = 7" }] });
    expect(r.content).toContain("1 question didn't check out");
    expect((await readSet(t.store, KEY, T0))!.items.map((i) => i.answer)).toEqual(["x = 6"]);
    const none = await run(PRACTICE_TOOL, { topic: "solving for x", questions: [{ q: "Solve 3x - 4 = 11", a: "x = 7" }] });
    expect(none.isError).toBe(true);
    expect(none.content).toContain("none of the answers checked out");
  });

  it("asks to confirm the number before texting three or more, then texts the questions without answers", async () => {
    const { t, run } = await onCall();
    const ask = await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN });
    expect(ask.content).toContain("the number ending in 5 6 7");
    expect(t.portLog.texts).toHaveLength(0);
    const sent = await run(PRACTICE_TOOL, { number_ok: true });
    expect(sent.isError).toBeFalsy();
    expect(sent.content).toContain("Texted 10 questions");
    expect(sent.content).toContain("call you back in 15 minutes");
    expect(t.portLog.texts).toHaveLength(1);
    const text = t.portLog.texts[0];
    expect(text).toMatchObject({ to: LEARNER, from: LINE });
    expect(text.body).toContain("10) Solve 3x + 3 = 30");
    expect(text.body).not.toContain("x = 6");
    expect((await readSet(t.store, KEY, T0))!.texted).toBe(true);
    // A second yes doesn't text the same set twice.
    expect((await run(PRACTICE_TOOL, { number_ok: true })).isError).toBe(true);
  });

  it("texts the answers only when asked, and reads them when the set wasn't texted", async () => {
    const { t, run } = await onCall();
    await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 4), number_ok: true });
    expect(t.portLog.texts).toHaveLength(1);
    const a = await run(PRACTICE_TOOL, { answers: true });
    expect(a.content).toContain("Texted the answers");
    expect(t.portLog.texts[1].body).toContain("1) x = 6");
    const other = await onCall();
    await other.run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 1) });
    const read = await other.run(PRACTICE_TOOL, { answers: true });
    expect(read.content).toContain("1) x = 6");
    expect(other.t.portLog.texts).toHaveLength(0);
  });

  it("reads a long set aloud when texts aren't available on the call", async () => {
    const { t, run } = await onCall(liveConfig({ recapFrom: null }));
    const r = await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN, number_ok: true });
    expect(r.content).toContain("Texting isn't available on this call");
    expect(r.content).toContain("10) Solve 3x + 3 = 30");
    expect(t.portLog.texts).toHaveLength(0);
  });

  it("stops texting at the per-call limit and after the learner replied STOP", async () => {
    const { t, run } = await onCall();
    for (let i = 0; i < 3; i++) await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 3), number_ok: true });
    expect(t.portLog.texts).toHaveLength(3);
    const fourth = await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 3), number_ok: true });
    expect(fourth.content).toContain("texted the most practice");
    expect(fourth.content).toContain("Read them aloud");

    const stopped = await onCall();
    stopped.t.ctx.ports.sendSms = async () => {
      throw Object.assign(new Error("Attempt to send to unsubscribed recipient"), { code: 21610 });
    };
    const r = await stopped.run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 3), number_ok: true });
    expect(r.content).toContain("replied STOP");
  });

  it("rejects badly formed sets and takes question/answer as well as q/a", () => {
    expect(typeof readSetInput({ topic: "x", questions: [] })).toBe("string");
    expect(typeof readSetInput({ topic: "", questions: TEN })).toBe("string");
    expect(typeof readSetInput({ topic: "x", questions: [...TEN, TEN[0]] })).toBe("string");
    expect(typeof readSetInput({ topic: "x", questions: [{ q: "Solve x = 1" }] })).toBe("string");
    expect(readSetInput({ topic: "x", questions: [{ question: "Solve 5x = 20", answer: "x = 4" }] })).toEqual({
      topic: "x",
      items: [{ question: "Solve 5x = 20", answer: "x = 4" }],
    });
  });

  it("sizes the time to the number of questions and formats the texts", () => {
    expect([1, 2, 3, 4, 10, 20].map(minutesFor)).toEqual([2, 3, 5, 6, 15, 15]);
    const set: PracticeSet = { id: "s", topic: "solving for x", items: [{ question: "Solve 5x = 20", answer: "x = 4" }], at: T0, texted: false };
    expect(questionsText(set)).toBe("Kopallo practice: solving for x\n1) Solve 5x = 20\nWork them out on paper. Kopallo will ask for your answers.");
    expect(answersText(set)).toBe("Kopallo answers: solving for x\n1) x = 4");
    expect(lastDigits("+27821234567")).toBe("567");
  });
});

describe("hang up and call back", () => {
  it("books a check-back sized to a fresh practice set and marks the call to hang up", async () => {
    const { t, run } = await onCall();
    await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 4), number_ok: true });
    const r = await run(TIMER_TOOL, { call_back: true });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("calls them back in 6 minutes to check their answers to the 4 practice questions");
    const schedules = [...t.portLog.schedules.values()];
    expect(schedules).toHaveLength(1);
    expect(schedules[0].at.getTime()).toBe(T0 + 6 * 60_000);
    expect(schedules[0].job.kind).toBe("callback");
    const check = await t.store.getRecord(checkKey(KEY), T0 / 1000);
    expect(check).toMatchObject({ dueAt: T0 + 6 * 60_000, minutes: 6 });
    expect(check!.setId).toBe((await readSet(t.store, KEY, T0))!.id);
    expect(await t.store.getRecord(checkHangKey("c1"), T0 / 1000)).not.toBeNull();
  });

  it("uses the learner's own time and what they're working on when there's no set", async () => {
    const { t, run } = await onCall();
    const r = await run(TIMER_TOOL, { call_back: true, seconds: 300, about: "question 4 of the homework" });
    expect(r.content).toContain("in 5 minutes to check how they got on");
    expect(await t.store.getRecord(checkKey(KEY), T0 / 1000)).toMatchObject({ about: "question 4 of the homework", minutes: 5 });
  });

  it("keeps the line open with the quiet timer when it can't call back", async () => {
    const off = await onCall(liveConfig({ callbackLines: [] }));
    const r = await off.run(TIMER_TOOL, { call_back: true, seconds: 240 });
    expect(r.content).toContain("Not booked: Kopallo can't ring this number back");
    expect(r.content).toContain("quiet timer of 4 minutes");
    expect(off.t.jobs.some((j) => j.kind === "timer")).toBe(true);
    expect(off.t.portLog.schedules.size).toBe(0);

    const short = await onCall();
    const s = await short.run(TIMER_TOOL, { call_back: true, seconds: 60 });
    expect(s.content).toContain("too short to hang up for");
    expect(short.t.portLog.schedules.size).toBe(0);

    const long = await onCall();
    expect((await long.run(TIMER_TOOL, { call_back: true, seconds: 2400 })).isError).toBe(true);
    expect((await long.run(TIMER_TOOL, { call_back: true })).content).toContain("Give seconds");
  });

  it("has its own daily limit, and falls back to the timer when it's reached", async () => {
    const { t, run } = await onCall(liveConfig({ maxCheckBacksPerCallerPerDay: 1 }));
    expect((await run(TIMER_TOOL, { call_back: true, seconds: 180 })).content).toContain("Booked.");
    const again = await run(TIMER_TOOL, { call_back: true, seconds: 180 });
    expect(again.content).toContain("they've had the most call-backs for today");
    expect(t.jobs.some((j) => j.kind === "timer")).toBe(true);
  });

  it("keeps the in-call timer for a plain short wait", async () => {
    const { t, run } = await onCall();
    const r = await run(TIMER_TOOL, { seconds: 90 });
    expect(r.content).toContain("Timer set for 1 and a half minutes");
    expect(t.portLog.schedules.size).toBe(0);
  });

  it("hangs up after the reply that says when it will call back", async () => {
    const t = makeContext({
      cfg: liveConfig(),
      now: () => T0,
      stream: scriptedStream([
        {
          deltas: [""],
          message: { content: [{ type: "tool_use", id: "toolu_1", name: TIMER_TOOL, input: { call_back: true, seconds: 240 } } as never], stop_reason: "tool_use" },
        },
        { deltas: ["I'll hang up now and call you back in 4 minutes. Good luck!"], message: { content: [{ type: "text", text: "I'll hang up now and call you back in 4 minutes. Good luck!", citations: null }], stop_reason: "end_turn" } },
      ]),
    });
    t.ctx.turn.sleep = async () => {};
    await t.store.createCall("c1", T0);
    await ws(t, setupFrame());
    await ws(t, { type: "prompt", voicePrompt: "yes call me back in 4 minutes", last: true });
    const end = spoken(t.sent).find((f) => f.type === "end");
    expect(JSON.parse(end!.handoffData!)).toEqual({ reason: END_GOODBYE });
    expect(t.logs.some((l) => l.event === "check_back_hang_up")).toBe(true);
    expect(t.portLog.schedules.size).toBe(1);
  });

  it("doesn't hang up when no check-back was booked in the turn", async () => {
    const t = makeContext();
    await t.store.createCall("c1", Date.now());
    expect(await hangUpForCheckBack(t.ctx, "c1", "t1")).toBe("none");
  });

  it("rings back when due, but not while the learner is still on a call", async () => {
    const { t, run } = await onCall();
    await run(TIMER_TOOL, { call_back: true, seconds: 180 });
    const [[name, sched]] = [...t.portLog.schedules.entries()];
    const id = (sched.job as { id: string }).id;
    expect(name).toBe(scheduleName(id));
    const deps = { cfg: t.ctx.cfg, store: t.store, ports: t.ctx.ports, now: () => T0 + 180_000, newId: t.ctx.newId, log: t.ctx.turn.log };
    // Still on the call (they kept talking): not rung.
    expect(await runCallback(deps, id)).toBe("busy");
    expect(t.portLog.calls).toHaveLength(0);

    const again = await onCall();
    await again.run(TIMER_TOOL, { call_back: true, seconds: 180 });
    const [[, s2]] = [...again.t.portLog.schedules.entries()];
    await handleWs(again.t.ctx, { requestContext: { routeKey: "$disconnect", connectionId: "c1" }, headers: {} } as never);
    const d2 = { cfg: again.t.ctx.cfg, store: again.t.store, ports: again.t.ctx.ports, now: () => T0 + 180_000, newId: again.t.ctx.newId, log: again.t.ctx.turn.log };
    expect(await runCallback(d2, (s2.job as { id: string }).id)).toBe("called");
    expect(again.t.portLog.calls).toEqual([{ to: LEARNER, from: LINE }]);
  });

  it("greets a check-back with time's up and has the tutor mark each answer", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 + 6 * 60_000 });
    const set: PracticeSet = { id: "set-1", topic: "solving for x", items: TEN.slice(0, 2).map((x) => ({ question: x.q, answer: x.a })), at: T0, texted: true };
    await saveSet(t.store, KEY, set);
    await t.store.putRecord(checkKey(KEY), { dueAt: T0 + 6 * 60_000, minutes: 6, setId: "set-1" }, T0 / 1000 + 3600);
    expect(await callbackPlan(t.store, KEY, T0 + 6 * 60_000)).toBe("check");
    expect(callbackWelcome("none", "check")).toBe("Hi, it's Kopallo, your AI maths buddy, calling you back as you asked! Time's up! Ready to go through your answers?");
    const answered = await handleCallbackAnswer(
      t.ctx,
      twilioPost("/callback-answer", { AccountSid: ACCOUNT_SID, CallSid: "CA9", Direction: "outbound-api", From: LINE, To: LEARNER, AnsweredBy: "human" }),
    );
    expect(answered.body).toContain("Time&apos;s up!");

    await t.store.createCall("c2", T0 + 6 * 60_000);
    await ws(t, setupFrame({ from: LINE, to: LEARNER, direction: "outbound-api" }), "c2");
    const carry = (await t.store.getCall("c2"))!.carry!;
    expect(carry).toContain("rung back, as agreed, to check their answers to 2 practice questions on solving for x");
    expect(carry).toContain("Solve 2x + 5 = 17 -> x = 6");
    expect(carry).toContain("score out of 2");
    // Used once: a later callback isn't a check-back.
    expect(await t.store.getRecord(checkKey(KEY), (T0 + 6 * 60_000) / 1000)).toBeNull();
  });

  it("only counts a check-back as due close to its time", () => {
    const rec = { dueAt: T0, about: "q4" };
    expect(plannedCheck(rec, T0 - 60_000)).toEqual({ about: "q4", setId: null });
    expect(plannedCheck(rec, T0 + 14 * 60_000)).not.toBeNull();
    expect(plannedCheck(rec, T0 + 16 * 60_000)).toBeNull();
    expect(plannedCheck(rec, T0 - 3 * 60_000)).toBeNull();
    expect(plannedCheck(null, T0)).toBeNull();
  });

  it("is cancelled with forget_me and by texting cancel, with the practice set", async () => {
    const { t, run } = await onCall();
    await run(PRACTICE_TOOL, { topic: "solving for x", questions: TEN.slice(0, 1) });
    await run(TIMER_TOOL, { call_back: true, seconds: 180 });
    await run(FORGET_TOOL, {});
    expect(await t.store.getRecord(checkKey(KEY), T0 / 1000)).toBeNull();
    expect(await t.store.getRecord(practiceKey(KEY), T0 / 1000)).toBeNull();
    expect(t.portLog.schedules.size).toBe(0);

    const other = await onCall();
    await other.run(TIMER_TOOL, { call_back: true, seconds: 180 });
    const deps = { cfg: other.t.ctx.cfg, store: other.t.store, ports: other.t.ctx.ports, now: () => T0, newId: other.t.ctx.newId, log: other.t.ctx.turn.log };
    expect(await cancelCallback(deps, KEY, "check")).toBe(true);
    expect(await other.t.store.getRecord(checkKey(KEY), T0 / 1000)).toBeNull();
  });

  it("defaults to six check-backs a learner a day", () => {
    const env = {
      PUBLIC_BASE_URL: BASE,
      WS_URL: "wss://example.execute-api.us-east-1.amazonaws.com/production",
      TABLE_NAME: "t",
      CALLER_HASH_SECRET: SECRET,
      TWILIO_ACCOUNT_SID: ACCOUNT_SID,
      TWILIO_AUTH_TOKEN: AUTH_TOKEN,
    };
    const saved = { ...process.env };
    try {
      Object.assign(process.env, env);
      delete process.env.MAX_CHECK_BACKS_PER_CALLER_PER_DAY;
      expect(loadConfig().maxCheckBacksPerCallerPerDay).toBe(6);
      process.env.MAX_CHECK_BACKS_PER_CALLER_PER_DAY = "2";
      expect(loadConfig().maxCheckBacksPerCallerPerDay).toBe(2);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

import { describe, expect, it } from "vitest";
import twilio from "twilio";
import type { HttpEvent } from "../src/http/common";
import { handleSms, PHOTO_WAITING_TEXT, waitingPhotoKey } from "../src/http/sms";
import { handleWs } from "../src/ws/handler";
import { callerKey } from "../src/callerKey";
import { escapeXml } from "../src/twilio/twiml";
import { FORGET_TOOL, RECAP_TOOL } from "../src/features/tools";
import { buildPlan, checkedPractice, mathsOf, readPackInput, reminderTime } from "../src/features/studyPack";
import { parseJob, runJob } from "../src/jobs/photo";
import { ACCOUNT_SID, AUTH_TOKEN, makeContext, testConfig } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
const US_LINE = "+12723980306";
const LEARNER = "+27821234567";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);
const MEDIA = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/MM${"a".repeat(32)}/Media/ME${"b".repeat(32)}`;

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
const hangUp = (t: ReturnType<typeof makeContext>, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$disconnect", connectionId } } as any);

/** Kop's live setup: one US number ringing and texting South African phones. */
function liveConfig(over = {}) {
  return testConfig({
    callbackLines: [US_LINE],
    schedulerRoleArn: "arn:aws:iam::123456789012:role/kopallo-scheduler",
    callbackTargetArn: "arn:aws:lambda:us-east-1:123456789012:function:kopallo-voice",
    photoTextNumbers: [],
    memoryDays: 30,
    recapFrom: US_LINE,
    ...over,
  });
}

const setup = { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: US_LINE };

async function onCall(cfg = liveConfig()) {
  const t = makeContext({ cfg, now: () => T0 });
  await t.store.createCall("c1", T0);
  await ws(t, setup);
  const state = (await t.store.getCall("c1"))!;
  const run = (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input);
  return { t, run, key: state.callerKey! };
}

const PACK = {
  mistake: "Find two numbers that multiply to c and add to b",
  practice_question: "Factorise x^2+7x+12",
  test_date: "2027-01-25",
  topics: ["factorising trinomials", "solving linear equations"],
  practice: [
    { question: "Factorise x^2+7x+12", answer: "(x+3)(x+4)" },
    { question: "Solve 2x+3=11", answer: "x=4" },
    { question: "Factorise x^2+5x+6", answer: "(x+1)(x+6)" },
  ],
  reminder: true,
};

describe("study plan", () => {
  it("plans from tomorrow to the day before the test, one topic a day, ending with mixed practice", () => {
    expect(buildPlan("2027-01-20", "2027-01-25", ["factorising", "equations"])).toEqual([
      "Thu 21 Jan: factorising",
      "Fri 22 Jan: equations",
      "Sat 23 Jan: factorising",
      "Sun 24 Jan: mixed practice from the sheet, then an early night",
    ]);
  });

  it("handles a test tomorrow, a far-away test and no test date", () => {
    expect(buildPlan("2027-01-20", "2027-01-21", ["x"])).toEqual(["Tonight: the practice sheet below, then an early night."]);
    const far = buildPlan("2027-01-20", "2027-02-10", ["fractions"]);
    expect(far).toHaveLength(6);
    expect(far[0]).toBe("Thu 4 Feb: fractions");
    expect(far[5]).toBe("Tue 9 Feb: mixed practice from the sheet, then an early night");
    expect(buildPlan("2027-01-20", null, [])).toEqual([
      "Thu 21 Jan: the questions from today",
      "Fri 22 Jan: the questions from today",
      "Sat 23 Jan: the questions from today",
    ]);
  });

  it("refuses test dates in the past or too far ahead, and odd input", () => {
    expect(typeof readPackInput({ test_date: "2027-01-20" }, "2027-01-20")).toBe("string");
    expect(typeof readPackInput({ test_date: "2027-03-30" }, "2027-01-20")).toBe("string");
    expect(typeof readPackInput({ test_date: "next friday" }, "2027-01-20")).toBe("string");
    expect(typeof readPackInput({ topics: ["a", "b", "c", "d", "e"] }, "2027-01-20")).toBe("string");
    expect(typeof readPackInput({ practice: [{ question: "Solve 2x=4" }] }, "2027-01-20")).toBe("string");
    expect(readPackInput({ test_date: "2027-01-25", topics: ["fractions"] }, "2027-01-20")).toEqual({
      testDate: "2027-01-25",
      topics: ["fractions"],
      practice: [],
      reminder: false,
      dailyTime: null,
      dailyTexts: false,
      calendar: false,
    });
  });
});

describe("practice sheet", () => {
  it("keeps only questions whose answer the maths checker confirms", () => {
    expect(mathsOf("Factorise x^2+7x+12")).toBe("x^2+7x+12");
    expect(mathsOf("Solve for x: 2x+3=11")).toBe("2x+3=11");
    const r = checkedPractice(PACK.practice);
    expect(r.kept.map((p) => p.answer)).toEqual(["(x+3)(x+4)", "x=4"]);
    expect(r.dropped).toBe(1);
  });
});

describe("study pack on a call (agent work for the learner)", () => {
  it("builds the pack, leaves off a wrong answer, books the reminder and texts the pack when the call ends", async () => {
    const { t, run } = await onCall();
    const r = await run(RECAP_TOOL, PACK);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("2 checked practice questions");
    expect(r.content).toContain("1 practice question didn't check out");
    // 18:00 on Sunday 24 January in Johannesburg is 16:00 UTC.
    expect(r.content).toContain("Sunday 24 January at 18:00");
    const [name, sched] = [...t.portLog.schedules.entries()][0];
    expect(name).toMatch(/^kopallo-cb-rm-/);
    expect(sched.at.getTime()).toBe(Date.UTC(2027, 0, 24, 16, 0));
    expect(sched.job).toEqual({ kind: "reminder", id: name.slice("kopallo-cb-".length) });
    expect(t.logs.find((l) => l.event === "study_pack_saved")?.detail).toEqual({ days: 5, topics: 2, practice: 2, dropped: 1, reminder: true });

    await hangUp(t);
    expect(t.portLog.texts).toHaveLength(1);
    const text = t.portLog.texts[0];
    expect(text).toMatchObject({ to: LEARNER, from: US_LINE });
    expect(text.body).toContain("Kopallo study pack for your test on Mon 25 Jan.");
    expect(text.body).toContain("Plan: Thu 21 Jan: factorising trinomials. Fri 22 Jan: solving linear equations.");
    expect(text.body).toContain("Practice: 1) Factorise x^2+7x+12 2) Solve 2x+3=11");
    expect(text.body).toContain("Answers: 1) (x+3)(x+4) 2) x=4");
    expect(text.body).not.toContain("(x+1)(x+6)");
    // About four SMS parts at most.
    expect(text.body.length).toBeLessThan(600);
  });

  it("sends the reminder when its schedule fires, and only once", async () => {
    const { t, run } = await onCall();
    await run(RECAP_TOOL, PACK);
    const job = [...t.portLog.schedules.values()][0].job;
    expect(parseJob(JSON.parse(JSON.stringify(job)))).toEqual(job);
    await runJob(t.ctx, job);
    await runJob(t.ctx, job);
    expect(t.portLog.texts).toEqual([
      {
        to: LEARNER,
        from: US_LINE,
        body: "Kopallo: your maths test is tomorrow. Remember: Find two numbers that multiply to c and add to b. Get some sleep. Good luck! Text STOP to stop these.",
      },
    ]);
  });

  it("asks for fixes when no practice answer checks out", async () => {
    const { run } = await onCall();
    const r = await run(RECAP_TOOL, { ...PACK, practice: [{ question: "Solve 2x=4", answer: "x=3" }] });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("none of the practice answers checked out");
  });

  it("skips the reminder where callbacks aren't set up, and still saves the pack", async () => {
    const { t, run } = await onCall(liveConfig({ schedulerRoleArn: null, callbackLines: [] }));
    const r = await run(RECAP_TOOL, PACK);
    expect(r.content).toContain("couldn't be booked");
    expect(t.portLog.schedules.size).toBe(0);
    await hangUp(t);
    expect(t.portLog.texts[0].body).toContain("Answers:");
  });

  it("keeps the plain recap when there's no test or practice", async () => {
    const { t, run } = await onCall();
    await run(RECAP_TOOL, { mistake: "Divide both sides by 2", practice_question: "Solve 2x + 5 = 17" });
    await hangUp(t);
    expect(t.portLog.texts[0].body).toBe("Kopallo recap: Divide both sides by 2. Try this: Solve 2x + 5 = 17");
  });

  it("cancels the reminder when the learner texts STOP or asks to be forgotten", async () => {
    const { t, run } = await onCall();
    await run(RECAP_TOOL, PACK);
    await handleSms(t.ctx, twilioPost("/sms", { AccountSid: ACCOUNT_SID, From: LEARNER, To: US_LINE, Body: "STOP", NumMedia: "0" }));
    expect(t.portLog.schedules.size).toBe(0);
    expect(t.logs.some((l) => l.event === "reminder_cancelled")).toBe(true);

    await run(RECAP_TOOL, PACK);
    expect(t.portLog.schedules.size).toBe(1);
    await run(FORGET_TOOL, {});
    expect(t.portLog.schedules.size).toBe(0);
  });

  it("works out the reminder time in the learner's zone, and skips one already past", () => {
    expect(reminderTime("2027-01-25", "Africa/Johannesburg", T0)).toBe(Date.UTC(2027, 0, 24, 16, 0));
    expect(reminderTime("2027-01-20", "Africa/Johannesburg", T0)).toBeNull();
  });

  it("tells the tutor to offer the pack when a test is coming", async () => {
    const { t } = await onCall();
    const state = (await t.store.getCall("c1"))!;
    expect(state.carry).toContain("want me to text you a plan up to your test and a few practice questions with answers, and a short reminder text each day at a time you pick?");
  });
});

describe("texts to the number", () => {
  const photo = (extra: Record<string, string> = {}) =>
    twilioPost("/sms", { AccountSid: ACCOUNT_SID, From: LEARNER, To: US_LINE, NumMedia: "1", MediaUrl0: MEDIA, MediaContentType0: "image/jpeg", ...extra });

  it("keeps a photo texted before a call, and reads it as soon as the call starts", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 });
    const res = await handleSms(t.ctx, photo());
    expect(res.body).toContain(escapeXml(PHOTO_WAITING_TEXT));
    expect(res.body).toContain("call me now");
    const key = callerKey(t.ctx.cfg.callerHashSecret, LEARNER);
    expect(await t.store.getRecord(waitingPhotoKey(key), Math.floor(T0 / 1000))).toEqual({ mediaUrl: MEDIA });

    await t.store.createCall("c1", T0);
    await ws(t, setup);
    expect(t.jobs).toContainEqual({ kind: "photo", connectionId: "c1", mediaUrl: MEDIA });
    expect(await t.store.getRecord(waitingPhotoKey(key), Math.floor(T0 / 1000))).toBeNull();
    expect(t.logs.some((l) => l.event === "photo_from_before_call")).toBe(true);
  });

  it("books a call and keeps the photo when the text says call me", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0, booking: { action: "call", when: "soon", minutesFromNow: 1 } as any });
    const res = await handleSms(t.ctx, photo({ Body: "call me now" }));
    expect(res.body).toContain("Kopallo will phone you in about 1 minute");
    expect(t.portLog.schedules.size).toBe(1);
    const key = callerKey(t.ctx.cfg.callerHashSecret, LEARNER);
    expect(await t.store.getRecord(waitingPhotoKey(key), Math.floor(T0 / 1000))).toEqual({ mediaUrl: MEDIA });
  });

  it("never keeps media from another host, and a waiting photo expires after 30 minutes", async () => {
    let now = T0;
    const t = makeContext({ cfg: liveConfig(), now: () => now });
    await handleSms(t.ctx, photo({ MediaUrl0: MEDIA.replace("api.twilio.com", "evil.example") }));
    const key = callerKey(t.ctx.cfg.callerHashSecret, LEARNER);
    expect(await t.store.getRecord(waitingPhotoKey(key), Math.floor(now / 1000))).toBeNull();

    await handleSms(t.ctx, photo());
    now += 31 * 60_000;
    await t.store.createCall("c1", now);
    await ws(t, setup);
    expect(t.jobs.filter((j) => j.kind === "photo")).toEqual([]);
  });

  it("answers a plain text from a South African phone the same as before", async () => {
    const t = makeContext({ cfg: liveConfig(), now: () => T0 });
    const res = await handleSms(t.ctx, twilioPost("/sms", { AccountSid: ACCOUNT_SID, From: LEARNER, To: US_LINE, Body: "hello", NumMedia: "0" }));
    expect(res.body).toContain("your AI maths homework buddy");
  });
});

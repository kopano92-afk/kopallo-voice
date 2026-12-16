import { describe, expect, it } from "vitest";
import type { HttpEvent } from "../src/http/common";
import { handlePlan } from "../src/http/plan";
import { handleWs } from "../src/ws/handler";
import { CANCEL_TOOL, FORGET_TOOL, RECAP_TOOL } from "../src/features/tools";
import { bookTexts, dailyTexts, readPackInput, type PackInput } from "../src/features/studyPack";
import { googleCalendarLink, planIcs } from "../src/features/planPage";
import { runJob } from "../src/jobs/photo";
import type { Job } from "../src/context";
import { ACCOUNT_SID, makeContext, testConfig } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
const US_LINE = "+12723980306";
const LEARNER = "+27821234567";
const ZONE = "Africa/Johannesburg";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);

function liveConfig(over = {}) {
  return testConfig({
    publicBaseUrl: BASE,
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

/** A call with a clock the test can move. */
async function onCall(cfg = liveConfig()) {
  const clock = { now: T0 };
  const t = makeContext({ cfg, now: () => clock.now });
  await t.store.createCall("c1", T0);
  await handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(setup) } as any);
  const state = (await t.store.getCall("c1"))!;
  const run = (name: string, input: unknown) => t.ctx.turn.tools!("c1", state, name, input);
  const hangUp = () => handleWs(t.ctx, { requestContext: { routeKey: "$disconnect", connectionId: "c1" } } as any);
  return { t, run, hangUp, clock, key: state.callerKey! };
}

const PLAN = {
  mistake: "Find two numbers that multiply to c and add to b",
  practice_question: "Factorise x^2+7x+12",
  test_date: "2027-01-25",
  topics: ["factorising trinomials", "solving linear equations"],
  practice: [
    { question: "Factorise x^2+7x+12", answer: "(x+3)(x+4)" },
    { question: "Solve 2x+3=11", answer: "x=4" },
  ],
  daily_texts: true,
  calendar: true,
  daily_time: "16:00",
};

function web(method: "GET" | "POST", path: string, ip = "198.51.100.9"): HttpEvent {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: {},
    isBase64Encoded: false,
    requestContext: { http: { method, path, sourceIp: ip } } as any,
  } as HttpEvent;
}

const lastJob = (t: ReturnType<typeof makeContext>) => [...t.portLog.schedules.values()].at(-1)!.job as Job;
const tokenIn = (body: string) => /\/p\/([A-Za-z0-9_-]{22})/.exec(body)![1];

describe("daily plan input", () => {
  it("needs a daily time between 07:00 and 20:00 for daily texts or a calendar", () => {
    expect(readPackInput({ daily_texts: true }, "2027-01-20")).toContain("what time suits them");
    expect(readPackInput({ calendar: true }, "2027-01-20")).toContain("what time suits them");
    expect(readPackInput({ daily_texts: true, daily_time: "21:30" }, "2027-01-20")).toContain("no texts at night");
    expect(readPackInput({ daily_texts: true, daily_time: "06:59" }, "2027-01-20")).toContain("no texts at night");
    expect(readPackInput({ daily_texts: true, daily_time: "20:01" }, "2027-01-20")).toContain("no texts at night");
    expect(readPackInput({ daily_texts: true, daily_time: "4pm" }, "2027-01-20")).toContain("HH:MM");
    const ok = readPackInput({ daily_texts: true, daily_time: "7:30" }, "2027-01-20") as PackInput;
    expect(ok.dailyTime).toBe("07:30");
    expect(ok.dailyTexts).toBe(true);
  });

  it("writes one text a plan day at their time, from what they got wrong, ending with the test reminder", () => {
    const input = readPackInput(PLAN, "2027-01-20") as PackInput;
    const texts = dailyTexts("2027-01-20", input, PLAN.practice, PLAN.mistake, PLAN.practice_question, ZONE, T0, null);
    // 16:00 in Johannesburg is 14:00 UTC, Thursday 21 to Sunday 24 January.
    expect(texts.map((x) => x.at)).toEqual([21, 22, 23, 24].map((d) => Date.UTC(2027, 0, d, 14, 0)));
    expect(texts[0].body).toBe(
      "Kopallo, Thu 21 Jan: today practise factorising trinomials. Try: Factorise x^2+7x+12. The answers are in your study pack. To stop these, reply STOP.",
    );
    expect(texts[1].body).toContain("solving linear equations. Try: Solve 2x+3=11.");
    expect(texts[3].body).toContain("your maths test is tomorrow!");
    expect(texts[3].body).toContain("Remember: Find two numbers that multiply to c and add to b.");
    for (const x of texts) expect(x.body.length).toBeLessThan(320);
  });

  it("sends tonight's text only, for a test tomorrow, and nothing already past", () => {
    const input = readPackInput({ ...PLAN, test_date: "2027-01-21" }, "2027-01-20") as PackInput;
    const texts = dailyTexts("2027-01-20", input, [], PLAN.mistake, PLAN.practice_question, ZONE, T0, null);
    expect(texts).toHaveLength(1);
    expect(texts[0].at).toBe(Date.UTC(2027, 0, 20, 14, 0));
    expect(texts[0].body).toContain("test is tomorrow");
    const late = dailyTexts("2027-01-20", input, [], PLAN.mistake, PLAN.practice_question, ZONE, Date.UTC(2027, 0, 20, 15, 0), null);
    expect(late).toHaveLength(0);
  });
});

describe("daily texts and calendar on a call", () => {
  it("books the first text, texts the plan link with the pack, and each text books the next", async () => {
    const { t, run, hangUp, clock } = await onCall();
    const r = await run(RECAP_TOOL, PLAN);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("4 daily reminder texts are booked, at 16:00 their time");
    expect(r.content).toContain("adds it to their phone calendar");
    // Only one text waits in the scheduler at a time.
    expect(t.portLog.schedules.size).toBe(1);
    expect([...t.portLog.schedules.values()][0].at.getTime()).toBe(Date.UTC(2027, 0, 21, 14, 0));
    expect(t.logs.find((l) => l.event === "study_plan_booked")?.detail).toEqual({ dailyTexts: 4, calendar: true });

    await hangUp();
    const pack = t.portLog.texts[0];
    expect(pack.to).toBe(LEARNER);
    expect(pack.body).toMatch(new RegExp(`Your plan and calendar: ${BASE}/p/[A-Za-z0-9_-]{22}$`));
    const token = tokenIn(pack.body);

    for (const day of [21, 22, 23, 24]) {
      clock.now = Date.UTC(2027, 0, day, 14, 0);
      await runJob(t.ctx, lastJob(t));
    }
    const daily = t.portLog.texts.slice(1);
    expect(daily).toHaveLength(4);
    expect(daily.every((x) => x.from === US_LINE && x.to === LEARNER)).toBe(true);
    expect(daily[0].body).toContain("Thu 21 Jan: today practise factorising trinomials");
    expect(daily[0].body).toContain(`To stop these, reply STOP or open ${BASE}/p/${token}`);
    expect(daily[3].body).toContain("test is tomorrow");
    // Nothing left after the last one.
    expect(t.logs.filter((l) => l.event === "reminder_sent").map((l) => l.detail?.left)).toEqual([3, 2, 1, 0]);
  });

  it("shows the private plan page, the calendar file and Google Calendar links, with no name or number", async () => {
    const { t, run, hangUp } = await onCall();
    await run(RECAP_TOOL, PLAN);
    await hangUp();
    const token = tokenIn(t.portLog.texts[0].body);

    const page = await handlePlan(t.ctx, web("GET", `/p/${token}`));
    expect(page.statusCode).toBe(200);
    expect(page.headers?.["content-type"]).toContain("text/html");
    expect(page.headers?.["x-robots-tag"]).toContain("noindex");
    expect(page.headers?.["content-security-policy"]).toContain("default-src 'none'");
    expect(page.body).toContain("Thu 21 Jan, 16:00");
    expect(page.body).toContain("Maths: factorising trinomials");
    expect(page.body).toContain("Add to Google Calendar");
    expect(page.body).toContain(`action="/p/${token}/stop"`);
    expect(page.body).not.toContain(LEARNER);
    expect(page.body).not.toContain("821234567");

    const ics = await handlePlan(t.ctx, web("GET", `/p/${token}/calendar.ics`));
    expect(ics.headers?.["content-type"]).toBe("text/calendar; charset=utf-8");
    const body = String(ics.body);
    expect(body.match(/BEGIN:VEVENT/g)).toHaveLength(4);
    expect(body).toContain("DTSTART:20270121T140000Z");
    expect(body).toContain("DTEND:20270121T143000Z");
    expect(body).toContain("TRIGGER:-PT10M");
    expect(body.endsWith("\r\n")).toBe(true);
    for (const line of body.split("\r\n")) expect(line.length).toBeLessThanOrEqual(75);
  });

  it("stops the texts from the page's button, and the page then says none are booked", async () => {
    const { t, run, hangUp } = await onCall();
    await run(RECAP_TOOL, PLAN);
    await hangUp();
    const token = tokenIn(t.portLog.texts[0].body);
    const name = [...t.portLog.schedules.keys()][0];

    const stopped = await handlePlan(t.ctx, web("POST", `/p/${token}/stop`));
    expect(stopped.body).toContain("Your reminder texts are stopped");
    expect(t.portLog.deleted).toContain(name);
    await runJob(t.ctx, { kind: "reminder", id: name.slice("kopallo-cb-".length) });
    expect(t.portLog.texts).toHaveLength(1);
    const page = await handlePlan(t.ctx, web("GET", `/p/${token}`));
    expect(page.body).toContain("No reminder texts are booked.");
    // A GET (a link preview, say) never stops anything.
    expect((await handlePlan(t.ctx, web("GET", `/p/${token}/stop`))).statusCode).toBe(404);
  });

  it("refuses wrong, malformed and forgotten links, and limits each address", async () => {
    const { t, run, hangUp } = await onCall();
    await run(RECAP_TOOL, PLAN);
    await hangUp();
    const token = tokenIn(t.portLog.texts[0].body);
    expect((await handlePlan(t.ctx, web("GET", `/p/${"A".repeat(22)}`))).statusCode).toBe(404);
    expect((await handlePlan(t.ctx, web("GET", "/p/short"))).statusCode).toBe(404);
    expect((await handlePlan(t.ctx, web("GET", `/p/${token}/other`))).statusCode).toBe(404);

    for (let i = 0; i < 60; i++) await handlePlan(t.ctx, web("GET", `/p/${token}`, "203.0.113.5"));
    expect((await handlePlan(t.ctx, web("GET", `/p/${token}`, "203.0.113.5"))).statusCode).toBe(429);

    const { t: t2, run: run2, hangUp: hangUp2 } = await onCall();
    await run2(RECAP_TOOL, PLAN);
    await hangUp2();
    const token2 = tokenIn(t2.portLog.texts[0].body);
    const state = (await t2.store.getCall("c1")) ?? null;
    expect(state).toBeNull();
    // The learner calls again and asks to be forgotten: the page goes too.
    await t2.store.createCall("c2", T0);
    await handleWs(t2.ctx, { requestContext: { routeKey: "$default", connectionId: "c2" }, headers: {}, body: JSON.stringify(setup) } as any);
    const s2 = (await t2.store.getCall("c2"))!;
    await t2.ctx.turn.tools!("c2", s2, FORGET_TOOL, {});
    expect((await handlePlan(t2.ctx, web("GET", `/p/${token2}`))).statusCode).toBe(404);
    expect(t2.portLog.schedules.size).toBe(0);
  });

  it("stops the texts when the learner asks on a call", async () => {
    const { t, run } = await onCall();
    await run(RECAP_TOOL, PLAN);
    const r = await run(CANCEL_TOOL, { texts: true });
    expect(r.content).toContain("no more reminder texts");
    expect(t.portLog.schedules.size).toBe(0);
    expect((await run(CANCEL_TOOL, { texts: true })).content).toContain("no reminder texts booked");
  });

  it("sends a calendar link without daily texts, and daily texts without a calendar", async () => {
    const a = await onCall();
    const r = await a.run(RECAP_TOOL, { ...PLAN, daily_texts: false });
    expect(r.content).not.toContain("daily reminder texts are booked");
    expect(a.t.portLog.schedules.size).toBe(0);
    await a.hangUp();
    expect(a.t.portLog.texts[0].body).toContain("Your plan and calendar: ");

    const b = await onCall();
    await b.run(RECAP_TOOL, { ...PLAN, calendar: false });
    await b.hangUp();
    // The link is still sent, so a learner whose STOP reply can't reach us can stop the texts.
    expect(b.t.portLog.texts[0].body).toMatch(/Your plan: https:/);
  });

  it("stops the run when the learner has replied STOP to Twilio, and holds to two texts a day", async () => {
    const { t, run, clock } = await onCall();
    await run(RECAP_TOOL, PLAN);
    t.ctx.ports.sendSms = async () => {
      throw Object.assign(new Error("Attempt to send to unsubscribed recipient"), { code: 21610 });
    };
    clock.now = Date.UTC(2027, 0, 21, 14, 0);
    const before = t.portLog.schedules.size;
    await runJob(t.ctx, lastJob(t));
    expect(t.logs.some((l) => l.event === "reminder_opted_out")).toBe(true);
    expect(t.portLog.schedules.size).toBe(before);

    // Many rebookings in one day still send at most two texts that day.
    const u = makeContext({ cfg: liveConfig(), now: () => T0 });
    const deps = { cfg: u.ctx.cfg, store: u.store, ports: u.ctx.ports, now: () => T0, newId: u.ctx.newId, log: u.ctx.turn.log };
    const texts = [12, 13, 14].map((h) => ({ at: Date.UTC(2027, 0, 20, h, 0), body: `text ${h}` }));
    expect(await bookTexts(deps, { callerKey: "k1", learner: LEARNER, texts })).toBe(3);
    for (let i = 0; i < 3; i++) await runJob(u.ctx, lastJob(u));
    expect(u.portLog.texts.map((x) => x.body)).toEqual(["text 12", "text 13"]);
    expect(u.logs.some((l) => l.event === "reminder_limit")).toBe(true);
  });

  it("asks for a time when the tutor leaves it out, and refuses one at night", async () => {
    const { run, t } = await onCall();
    const r = await run(RECAP_TOOL, { ...PLAN, daily_time: undefined });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("what time suits them");
    const night = await run(RECAP_TOOL, { ...PLAN, daily_time: "21:00" });
    expect(night.isError).toBe(true);
    expect(t.portLog.schedules.size).toBe(0);
  });
});

describe("calendar file and links", () => {
  it("escapes text, folds long lines and makes a working Google Calendar link", () => {
    const ev = { at: Date.UTC(2027, 0, 21, 14, 0), title: "Maths: a, b; c\\d", detail: "x".repeat(200) };
    const ics = planIcs("A".repeat(22), [ev], T0);
    expect(ics).toContain("SUMMARY:Maths: a\\, b\\; c\\\\d");
    for (const line of ics.split("\r\n")) expect(line.length).toBeLessThanOrEqual(75);
    // Unfolding gives the description back whole.
    expect(ics.replace(/\r\n /g, "")).toContain(`DESCRIPTION:${"x".repeat(200)}`);
    const link = new URL(googleCalendarLink(ev));
    expect(link.origin + link.pathname).toBe("https://calendar.google.com/calendar/render");
    expect(link.searchParams.get("action")).toBe("TEMPLATE");
    expect(link.searchParams.get("dates")).toBe("20270121T140000Z/20270121T143000Z");
    expect(link.searchParams.get("text")).toBe("Maths: a, b; c\\d");
  });

  it("escapes page text", async () => {
    const { t, run, hangUp } = await onCall();
    await run(RECAP_TOOL, { ...PLAN, topics: ["x<5 \"inequalities\""] });
    await hangUp();
    const page = await handlePlan(t.ctx, web("GET", `/p/${tokenIn(t.portLog.texts[0].body)}`));
    expect(page.body).toContain("x&lt;5 &quot;inequalities&quot;");
    expect(page.body).not.toContain("x<5");
  });
});

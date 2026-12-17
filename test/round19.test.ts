import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import type { HttpEvent } from "../src/http/common";
import { handleStudyPdf } from "../src/http/studyPdf";
import { handleWs } from "../src/ws/handler";
import { FEATURE_TOOLS, FORGET_TOOL, RECAP_TOOL } from "../src/features/tools";
import { CALCULUS_KINDS, calculusKindIn, checkCalculus, makeCalculus, type CalcLevel } from "../src/features/calculus";
import { checkedPractice } from "../src/features/studyPack";
import { readTestAsk, sayTestDay } from "../src/features/testDay";
import { offerKey, packOfferLine } from "../src/features/flow";
import { readSet } from "../src/features/practice";
import { pickTools } from "../src/tutor/toolPick";
import { SYSTEM_PROMPT } from "../src/tutor/prompt";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
const LINE = "+12723980306";
const LEARNER = "+27821234567";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);
const TODAY = "2027-01-20";

function liveConfig(over = {}) {
  return testConfig({
    publicBaseUrl: BASE,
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

/** A call with a movable clock, the AI scripted, and a way to run tools directly. */
async function onCall(replies: Scripted[] = [], calls: MessageCreateParamsNonStreaming[] = [], cfg = liveConfig()) {
  const clock = { now: T0 };
  const t = makeContext({ cfg, now: () => clock.now, stream: scriptedStream(replies, calls) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", T0);
  await ws(t, setupFrame);
  t.sent.length = 0;
  const state = (await t.store.getCall("c1"))!;
  const run = async (name: string, input: unknown) => t.ctx.turn.tools!("c1", (await t.store.getCall("c1"))!, name, input);
  return { t, run, clock, key: state.callerKey! };
}

function web(path: string, ip = "198.51.100.9", method: "GET" | "POST" = "GET"): HttpEvent {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: {},
    isBase64Encoded: false,
    requestContext: { http: { method, path, sourceIp: ip } } as never,
  } as HttpEvent;
}

const pdfToken = (body: string) => /\/s\/([A-Za-z0-9_-]{22})/.exec(body)![1];

// A fixed "random" so generated questions repeat between runs.
function seeded(seed = 7) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

const CALC_PDF = {
  topic: "calculus",
  focus: "differentiation",
  grade: 12,
  notes: ["The power rule: the derivative of x^n is n x^(n-1).", "The derivative of a constant is 0."],
  example: { question: "Differentiate f(x) = 3x^2 - 4x", steps: ["f'(x) = 2*3x - 4"], answer: "f'(x) = 6x - 4" },
  questions: [
    { q: "Differentiate f(x) = x^3 + 2x", a: "f'(x) = 3x^2 + 2" },
    { q: "Determine dy/dx if y = 5x^2 - 7", a: "dy/dx = 10x" },
    { q: "Differentiate f(x) = 4x^3 - x^2 + 6", a: "f'(x) = 12x^2 - 2x" },
    { q: "Differentiate f(x) = 2x^4", a: "f'(x) = 8x^3" },
  ],
};

// ---- Calculus questions, made and checked in code ------------------------------

describe("calculus checking", () => {
  it("checks derivatives, tangents, turning points and optimisation, and leaves other maths alone", () => {
    expect(checkCalculus({ question: "Differentiate f(x) = 3x^2 - 4x", answer: "f'(x) = 6x - 4" })).toBe(true);
    expect(checkCalculus({ question: "Differentiate f(x) = 3x^2 - 4x", answer: "f'(x) = 6x" })).toBe(false);
    expect(checkCalculus({ question: "Determine f'(x) from first principles if f(x) = x^2", answer: "f'(x) = 2x" })).toBe(true);
    expect(checkCalculus({ question: "Determine the equation of the tangent to f(x) = x^2 at x = 1", answer: "y = 2x - 1" })).toBe(true);
    expect(checkCalculus({ question: "Determine the equation of the tangent to f(x) = x^2 at x = 1", answer: "y = 2x + 1" })).toBe(false);
    expect(checkCalculus({ question: "Solve 2x+5=17", answer: "x=6" })).toBeNull();
  });

  it("makes checked questions of every kind and level", () => {
    for (const kind of CALCULUS_KINDS) {
      for (const level of ["easier", "standard", "harder"] as CalcLevel[]) {
        const items = makeCalculus(kind, 5, level, seeded());
        expect(items).toHaveLength(5);
        for (const item of items) expect(checkCalculus(item)).toBe(true);
      }
    }
  });

  it("hears which part of calculus a learner means", () => {
    expect(calculusKindIn("give me calculus questions")).toBe("mixed");
    expect(calculusKindIn("I need help with the chain of turning points")).toBe("stationary_points");
    expect(calculusKindIn("solve for x")).toBeNull();
  });

  it("lets the study pack keep a calculus question the old checker dropped", () => {
    const kept = checkedPractice([{ question: "Differentiate f(x) = x^3", answer: "f'(x) = 3x^2" }]).kept;
    expect(kept).toHaveLength(1);
  });
});

// ---- "I have a maths test next Tuesday" -------------------------------------------

describe("hearing a test day", () => {
  it("reads Kop's words as a test next Tuesday, from Wednesday 20 January", () => {
    expect(readTestAsk("I have a maths test next Tuesday", TODAY)).toEqual({ date: "2027-01-26", subject: "maths" });
    expect(readTestAsk("I'm writing an exam tomorrow", TODAY)!.date).toBe("2027-01-21");
    expect(readTestAsk("my test is the day after tomorrow", TODAY)!.date).toBe("2027-01-22");
    expect(readTestAsk("I have a test next week", TODAY)!.date).toBeNull();
  });

  it("ignores questions, past tests and 'test me'", () => {
    expect(readTestAsk("test me on calculus", TODAY)).toBeNull();
    expect(readTestAsk("do I have a test on Tuesday?", TODAY)).toBeNull();
    expect(readTestAsk("I wrote my test yesterday", TODAY)).toBeNull();
  });

  it("says the day the way people say it", () => {
    expect(sayTestDay(TODAY, "2027-01-21")).toBe(" tomorrow");
    expect(sayTestDay(TODAY, "2027-01-26")).toBe(" on Tuesday");
    expect(sayTestDay(TODAY, null)).toBe("");
  });
});

describe("the study pack offer, made in code", () => {
  it("offers the study plan on 'I have a maths test next Tuesday', once a call, without the AI", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const { t } = await onCall([text("Which topics are in the test?")], calls);
    await say(t, "I have a maths test next Tuesday");
    expect(said(t)).toContain(packOfferLine(" on Tuesday"));
    expect(calls).toHaveLength(0);
    expect(await t.store.getRecord(offerKey("c1"), Math.floor(T0 / 1000))).toMatchObject({ kind: "pack", date: "2027-01-26" });
    expect(events(t, "flow_offer")[0]).toMatchObject({ kind: "pack", days: 6 });

    await say(t, "yes please");
    const note = JSON.stringify(calls[0].messages);
    expect(note).toContain("said yes to the study pack");
    expect(note).toContain("text_recap with test_date 2027-01-26");
    expect(note).toContain("never say you can't send a link");
    // Claude gets every tool, the study pack and PDF ones included.
    const names = calls[0].tools!.map((x) => (x as { name: string }).name);
    expect(names).toEqual(expect.arrayContaining(["text_recap", "practice_questions", "study_pdf"]));
  });

  it("doesn't offer twice in a call", async () => {
    const { t } = await onCall([text("Sure."), text("Okay."), text("Okay.")]);
    await say(t, "I have a maths test next Tuesday");
    await say(t, "no thanks");
    t.sent.length = 0;
    await say(t, "I have a maths test next Tuesday");
    expect(said(t)).not.toContain("Good luck for your test");
  });

  it("tells the AI links go by text, so it never says it can't send one", () => {
    expect(SYSTEM_PROMPT).toContain("never say you can't send one");
  });

  it("offers the study pack and PDF tools to the free routes for Kop's words", () => {
    expect(pickTools("I have a maths test next Tuesday", "")).toContain("text_recap");
    const calc = pickTools("give me calculus questions", "");
    expect(calc).toContain("practice_questions");
    expect(calc).toContain("study_pdf");
  });
});

describe("calculus practice on a call", () => {
  it("makes 5 checked calculus questions in code and texts them on yes", async () => {
    const { t, key } = await onCall([]);
    await say(t, "give me 5 calculus questions");
    expect(said(t)).toContain("Shall I text them");
    const set = (await readSet(t.store, key, T0))!;
    expect(set.items).toHaveLength(5);
    for (const item of set.items) expect(checkCalculus(item)).toBe(true);
    await say(t, "yes");
    expect(t.portLog.texts).toHaveLength(1);
    expect(t.portLog.texts[0].body).toContain(set.items[0].question);
  });

  it("makes calculus questions when the AI asks with make", async () => {
    const { run, key, t } = await onCall();
    const r = await run("practice_questions", { topic: "calculus", make: "tangents", count: 4 });
    expect(r.isError).toBeFalsy();
    const set = (await readSet(t.store, key, T0))!;
    expect(set.items).toHaveLength(4);
    expect(set.items[0].question).toMatch(/tangent/);
    expect(events(t, "practice_set_made")[0]).toMatchObject({ made: "tangents" });
  });

  it("fills a calculus study pack with checked calculus questions", async () => {
    const { run, t } = await onCall();
    const r = await run(RECAP_TOOL, {
      mistake: "Forgot to bring the power down",
      practice_question: "Differentiate f(x) = x^3",
      test_date: "2027-01-26",
      topics: ["calculus"],
      practice: [],
      calendar: true,
      daily_time: "17:00",
    });
    expect(r.isError).toBeFalsy();
    expect(events(t, "study_pack_saved")[0]).toMatchObject({ practice: 4, dropped: 0 });
    // The pack is texted when the call ends.
    await handleWs(t.ctx, { requestContext: { routeKey: "$disconnect", connectionId: "c1" } } as never);
    const pack = t.portLog.texts.map((x) => x.body).join("\n");
    expect(pack).toContain("/p/");
  });
});

// ---- Study PDFs ---------------------------------------------------------------------

describe("study PDF", () => {
  it("makes a checked PDF, asks before texting, then texts a private link with no number in it", async () => {
    const { run, t } = await onCall();
    const made = await run("study_pdf", CALC_PDF);
    expect(made.isError).toBeFalsy();
    expect(made.content).toContain("Made pack 1");
    expect(made.content).toContain("number ending in");
    expect(t.portLog.texts).toHaveLength(0);
    expect(events(t, "pack_made")[0]).toMatchObject({ topic: "calculus", questions: 6, version: 1, example: true });

    const sent = await run("study_pdf", { number_ok: true });
    expect(sent.isError).toBeFalsy();
    expect(t.portLog.texts).toHaveLength(1);
    const body = t.portLog.texts[0].body;
    expect(body).toContain(`${BASE}/s/`);
    expect(body).not.toContain("821234567");
    expect(events(t, "pdf_link_texted")).toHaveLength(1);
    // The same link isn't sent twice.
    expect((await run("study_pdf", { number_ok: true })).isError).toBe(true);
  });

  it("makes calculus questions itself from make alone, and a refine is pack 2", async () => {
    const { run, t } = await onCall();
    const first = await run("study_pdf", { topic: "calculus", make: "derivatives", number_ok: true });
    expect(first.isError).toBeFalsy();
    const second = await run("study_pdf", { topic: "calculus", focus: "turning points", make: "stationary_points", level: "harder", count: 4 });
    expect(second.content).toContain("Made pack 2");
    expect(second.content).toContain("It replaces pack 1");
    expect(events(t, "pack_made").map((e) => e.questions)).toEqual([6, 4]);
    expect(events(t, "pack_made")[1]).toMatchObject({ version: 2, level: "harder" });
  });

  it("refuses a PDF when too few questions check out", async () => {
    const { run, t } = await onCall();
    const r = await run("study_pdf", {
      topic: "linear equations",
      questions: [
        { q: "Solve 2x+5=17", a: "x=5" },
        { q: "Solve 3x-1=8", a: "x=4" },
        { q: "Solve x+4=9", a: "x=5" },
      ],
    });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("only 1 of the questions checked out");
    expect(events(t, "pack_made")).toHaveLength(0);
    // A calculus topic is filled with Kopallo's own checked questions instead, even without make.
    const calc = await run("study_pdf", { topic: "calculus", questions: [{ q: "Differentiate f(x) = x^2", a: "f'(x) = x" }] });
    expect(calc.content).toContain("Made pack 1");
    expect(events(t, "pack_made")[0]).toMatchObject({ questions: 6, dropped: 1 });
  });

  it("stops at 8 PDFs a day", async () => {
    const { run } = await onCall();
    for (let i = 0; i < 8; i++) expect((await run("study_pdf", { topic: "calculus", make: "derivatives" })).content).toContain("Made pack");
    expect((await run("study_pdf", { topic: "calculus", make: "derivatives" })).content).toContain("the most study PDFs for today");
  });

  it("serves the PDF at its private link, and 404 for a wrong or expired one", async () => {
    const { run, t, clock } = await onCall();
    await run("study_pdf", { ...CALC_PDF, number_ok: true });
    const token = pdfToken(t.portLog.texts[0].body);

    const res = await handleStudyPdf(t.ctx, web(`/s/${token}`));
    expect(res.statusCode).toBe(200);
    expect(res.isBase64Encoded).toBe(true);
    expect(res.headers!["content-type"]).toBe("application/pdf");
    expect(res.headers!["cache-control"]).toBe("no-store");
    expect(Buffer.from(res.body!, "base64").subarray(0, 5).toString()).toBe("%PDF-");
    expect(events(t, "pdf_opened")[0]).toMatchObject({ questions: 6, version: 1 });

    expect((await handleStudyPdf(t.ctx, web(`/s/${"A".repeat(22)}`))).statusCode).toBe(404);
    expect((await handleStudyPdf(t.ctx, web("/s/short"))).statusCode).toBe(404);
    expect((await handleStudyPdf(t.ctx, web(`/s/${token}`, "198.51.100.9", "POST"))).statusCode).toBe(404);

    // MEMORY_DAYS is 30, so the link lasts 30 days.
    clock.now = T0 + 29 * 86400_000;
    expect((await handleStudyPdf(t.ctx, web(`/s/${token}`, "198.51.100.10"))).statusCode).toBe(200);
    clock.now = T0 + 31 * 86400_000;
    expect((await handleStudyPdf(t.ctx, web(`/s/${token}`, "198.51.100.11"))).statusCode).toBe(404);
  });

  it("limits each address to 60 opens an hour", async () => {
    const { run, t } = await onCall();
    await run("study_pdf", { topic: "calculus", make: "derivatives", number_ok: true });
    const token = pdfToken(t.portLog.texts[0].body);
    for (let i = 0; i < 60; i++) expect((await handleStudyPdf(t.ctx, web(`/s/${token}`, "203.0.113.5"))).statusCode).toBe(200);
    expect((await handleStudyPdf(t.ctx, web(`/s/${token}`, "203.0.113.5"))).statusCode).toBe(429);
  });

  it("forget me removes the PDFs", async () => {
    const { run, t } = await onCall();
    await run("study_pdf", { topic: "calculus", make: "derivatives", number_ok: true });
    const token = pdfToken(t.portLog.texts[0].body);
    await run(FORGET_TOOL, { confirm: true });
    expect((await handleStudyPdf(t.ctx, web(`/s/${token}`))).statusCode).toBe(404);
  });

  it("is in the tool list Claude sees", () => {
    expect(FEATURE_TOOLS.map((x) => x.name)).toContain("study_pdf");
  });
});

// ---- Live test 6 (Dec 17, 542904d) ---------------------------------------------------

describe("live test 6: 'I have a maths test, calculus'", () => {
  it("hears a test with no day said, and leaves lines about marks alone", () => {
    expect(readTestAsk("I have a math test calculus", TODAY)).toEqual({ date: null, subject: "maths" });
    expect(readTestAsk("I have a maths test, calculus", TODAY)!.date).toBeNull();
    expect(readTestAsk("I got 40% in my maths test", TODAY)).toBeNull();
    expect(readTestAsk("my test marks are bad", TODAY)).toBeNull();
    expect(readTestAsk("I like my maths teacher", TODAY)).toBeNull();
  });

  it("offers the study pack in code, and the yes tells the AI to ask the day", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const { t } = await onCall([text("Which day is the test?")], calls);
    await say(t, "I have a math test calculus");
    expect(said(t)).toContain("Want me to text you a study plan");
    await say(t, "yes");
    expect(JSON.stringify(calls[0].messages)).toContain("ask which day the test is");
  });

  it("replaces AI calculus questions the checker can't confirm with checked ones, instead of an error", async () => {
    const { run, key, t } = await onCall();
    const r = await run("practice_questions", {
      topic: "calculus",
      questions: [
        { q: "Find the stationary points of the curve given", a: "they are where the gradient is zero" },
        { q: "Differentiate f(x) = x^3", a: "f'(x) = 3x^2" },
        { q: "Explain the chain rule", a: "multiply by the inner derivative" },
      ],
    });
    expect(r.isError).toBeFalsy();
    const set = (await readSet(t.store, key, T0))!;
    expect(set.items).toHaveLength(3);
    for (const item of set.items) expect(checkCalculus(item)).toBe(true);
    expect(events(t, "practice_set_made")[0]).toMatchObject({ questions: 3, dropped: 2, made: "stationary_points", filled: 2 });
  });

  it("makes calculus questions when the AI names the topic but sends none", async () => {
    const { run, key, t } = await onCall();
    expect((await run("practice_questions", { topic: "differentiation", questions: [] })).isError).toBeFalsy();
    expect((await readSet(t.store, key, T0))!.items).toHaveLength(5);
  });

  it("fills the study pack with calculus questions when calculus is only in the mistake", async () => {
    const { run, t } = await onCall();
    const r = await run(RECAP_TOOL, {
      mistake: "Forgot to multiply by the power when differentiating",
      practice_question: "Differentiate f(x) = x^4",
      test_date: "2027-01-26",
      topics: ["Paper 1"],
      practice: [{ question: "Find the turning point of the graph", answer: "where it turns" }],
    });
    expect(r.isError).toBeFalsy();
    expect(events(t, "study_pack_saved")[0]).toMatchObject({ practice: 4 });
  });
});

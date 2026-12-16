import { describe, expect, it } from "vitest";
import { handleWs } from "../src/ws/handler";
import { PAST_PAPER_TOOL } from "../src/features/tools";
import { PAST_PAPER_INDEX, STYLE_PRACTICE, findPastPapers, paperLinkText, pastPaperWords, practiceChecks, termOf, type StylePractice } from "../src/features/pastPapers";
import { ACCOUNT_SID, makeContext, testConfig } from "./fakes";

const US_LINE = "+12723980306";
const LEARNER = "+27821234567";
const T0 = Date.UTC(2027, 0, 20, 8, 0);
const setup = { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: US_LINE };

async function onCall(over = {}) {
  const t = makeContext({ cfg: testConfig({ recapFrom: US_LINE, callbackLines: [US_LINE], photoTextNumbers: [], ...over }), now: () => T0 });
  await t.store.createCall("c1", T0);
  await handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(setup) } as any);
  const state = (await t.store.getCall("c1"))!;
  const run = (input: unknown) => t.ctx.turn.tools!("c1", state, PAST_PAPER_TOOL, input);
  return { t, run };
}

describe("past-paper index", () => {
  it("only holds Grade 12 Paper 1 entries with a tip, a source and an official https page", () => {
    expect(PAST_PAPER_INDEX.length).toBeGreaterThan(0);
    for (const q of PAST_PAPER_INDEX) {
      expect(q.grade).toBe(12);
      expect(q.paper).toBe(1);
      expect(q.sitting).toMatch(/^November 20(23|24)$/);
      expect(q.question).toMatch(/^\d+(\.\d+){0,2}$/);
      expect(q.tip.length).toBeGreaterThan(20);
      expect(q.tipFrom).toMatch(/chief marker's report on November 20(23|24) Paper 1/);
      expect(q.paperUrl).toMatch(/^https:\/\/(wcedeportal\.westerncape\.gov\.za|www\.education\.gov\.za)\//);
      expect(q.tipFrom.endsWith(q.sitting + " Paper 1")).toBe(true);
    }
  });

  it("checks every one of Kopallo's own practice answers with real maths", () => {
    for (const p of STYLE_PRACTICE) expect(practiceChecks(p), p.question).toBe(true);
  });

  it("refuses a practice item whose answer is wrong", () => {
    const wrongDerivative: StylePractice = { ...STYLE_PRACTICE[0], check: { kind: "derivative", f: "2x^3 - 5x^2 + 4", answer: "6x^2 - 5x" } };
    // The common mistake from the 2024 report: y from f'(2) instead of f(2).
    const wrongTangent: StylePractice = { ...STYLE_PRACTICE[3], check: { kind: "tangent", f: "x^3 - 2x", at: 2, gradient: 10, intercept: -10 } };
    const wrongTurning: StylePractice = { ...STYLE_PRACTICE[4], check: { kind: "stationary", f: "x^3 - 3x^2 - 9x + 5", xs: [1, -3] } };
    const unreadable: StylePractice = { ...STYLE_PRACTICE[0], check: { kind: "derivative", f: "2x^3 +", answer: "6x^2" } };
    for (const p of [wrongDerivative, wrongTangent, wrongTurning, unreadable]) expect(practiceChecks(p)).toBe(false);
  });

  it("narrows to the part of calculus the learner named", () => {
    const r = findPastPapers({ grade: 12, topic: "first principles", term: null });
    if (r.kind !== "found") throw new Error(r.kind);
    expect(r.questions.map((q) => `${q.sitting} ${q.question}`)).toEqual(["November 2024 8.3.1", "November 2023 7"]);
    expect(r.practice.map((p) => p.part)).toEqual(["first-principles"]);
    const all = findPastPapers({ grade: null, topic: "Calculus", term: null });
    if (all.kind !== "found") throw new Error(all.kind);
    // One question for each part of calculus, so the learner can choose.
    expect(all.questions.map((q) => q.part)).toEqual(["rules", "tangent", "first-principles", "cubic", "rates", "optimisation"]);
  });

  it("is honest about other grades and topics", () => {
    expect(findPastPapers({ grade: 10, topic: "calculus", term: null })).toEqual({ kind: "not-grade-12", grade: 10 });
    expect(findPastPapers({ grade: 12, topic: "trigonometry", term: null }).kind).toBe("not-indexed");
    expect(pastPaperWords({ kind: "not-grade-12", grade: 11 }, null, true)).toContain("don't have Grade 11 past papers yet");
  });

  it("reads the term the learner said", () => {
    expect(termOf("term 1")).toBe(1);
    expect(termOf("Term two")).toBe(2);
    expect(termOf("finals")).toBeNull();
    expect(termOf(null)).toBeNull();
  });

  it("tells the tutor to cite the paper, never invent it, and say term tests aren't national", () => {
    const r = findPastPapers({ grade: 12, topic: "tangent", term: null });
    const words = pastPaperWords(r, 2, true);
    expect(words).toContain("Term 2 tests are set by schools or provinces");
    expect(words).toContain("November 2024, question 8.2 (question 8 is worth 18 marks)");
    expect(words).toContain("Many learners used f dash of 2 for y");
    expect(words).toContain("Never make up a past-paper question or its answer");
    expect(words).toContain("text_link true");
    expect(words).toContain("Say it's Kopallo's question, not from a past paper");
    expect(words).toContain("y equals 10 x minus 16");
    expect(pastPaperWords(r, 4, false)).not.toContain("Term 4");
    expect(pastPaperWords(r, null, false)).not.toContain("text_link");
  });

  it("keeps the link text short and plain", () => {
    const text = paperLinkText(PAST_PAPER_INDEX[2]);
    expect(text).toBe("Kopallo: the official Grade 12 Maths Paper 1, November 2024. Try question 8.2: https://wcedeportal.westerncape.gov.za/eresource/2024-novdec-nsc-mathematics-p1");
    expect(text.length).toBeLessThanOrEqual(160);
  });
});

describe("past_paper tool on a call", () => {
  it("answers with the index and logs what it found, without texting", async () => {
    const { t, run } = await onCall();
    const r = await run({ topic: "calculus", grade: 12, term: "term 1" });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("Term 1 tests are set by schools or provinces");
    expect(r.content).toContain("November 2023, question 9");
    expect(t.portLog.texts).toEqual([]);
    expect(t.logs.find((l) => l.event === "past_paper_found")?.detail).toEqual({ kind: "found", questions: 6, practice: STYLE_PRACTICE.length, term: 1 });
  });

  it("texts the official link only when asked, at most twice a call", async () => {
    const { t, run } = await onCall();
    const one = await run({ topic: "first principles", text_link: true });
    expect(one.content).toContain("question 8.3.1 is the one to open");
    expect(t.portLog.texts).toEqual([{ to: LEARNER, from: US_LINE, body: expect.stringContaining("Try question 8.3.1: https://wcedeportal") }]);
    await run({ topic: "cubic", text_link: true });
    const third = await run({ topic: "tangent", text_link: true });
    expect(third.content).toContain("already texted two links");
    expect(t.portLog.texts.length).toBe(2);
  });

  it("can't text when texts aren't set up, and says so", async () => {
    const { t, run } = await onCall({ recapFrom: null });
    const r = await run({ topic: "calculus", text_link: true });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Texts aren't available");
    expect(t.portLog.texts).toEqual([]);
    expect((await run({ topic: "calculus" })).content).not.toContain("text_link");
  });

  it("needs a topic", async () => {
    const { run } = await onCall();
    expect((await run({})).isError).toBe(true);
  });
});

describe("first note", () => {
  it("tells the tutor past papers exist, on phone and website calls", async () => {
    const { firstNote } = await import("../src/features/firstNote");
    const t = makeContext({ cfg: testConfig(), now: () => T0 });
    for (const parties of [
      { learner: LEARNER, line: US_LINE, callerKey: "k".repeat(64), photoWay: "none", callback: false },
      { learner: "client:web1", line: null, callerKey: "w".repeat(64), photoWay: "none", callback: false },
    ]) {
      const note = await firstNote(t.ctx.cfg, t.store, T0, parties as never);
      expect(note).toContain("use past_paper with their topic, grade and term");
      expect(note).toContain("never make up a past-paper question");
    }
  });
});

describe("working words", () => {
  it("says what it's doing while it looks up past papers", async () => {
    const { workingPhrase } = await import("../src/tutor/turn");
    expect(workingPhrase([PAST_PAPER_TOOL])).toBe("Let me find those past paper questions.");
  });
});

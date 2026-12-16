/**
 * Past exam papers, by topic.
 *
 * Kopallo does not copy exam papers. The Department of Basic Education keeps
 * all rights in its papers, so this file holds only an index: which question
 * of which real paper covers which topic, how many marks it carried, and the
 * common mistake that the Eastern Cape's chief markers wrote up in their
 * public reports on that paper. The tutor names the paper and question aloud,
 * the learner reads the question from their own copy (or Kopallo texts them
 * the official link), and Kopallo checks their working step by step.
 *
 * When the learner wants extra practice, Kopallo offers its own questions in
 * the same style. Those are labelled as Kopallo's, never as from a past paper,
 * and their answers are checked here, with mathjs, before they are used.
 *
 * Scope for now: Grade 12 Mathematics Paper 1 calculus, November 2023 and
 * November 2024. Term tests are set by schools and provinces, so there is no
 * national paper to index for them.
 */
import { create, all } from "mathjs";

const math = create(all, {});

export type CalculusPart = "rules" | "first-principles" | "tangent" | "cubic" | "optimisation" | "rates";

export interface PaperQuestion {
  grade: 12;
  /** The exam sitting, as said aloud. */
  sitting: string;
  paper: 1 | 2;
  /** The question number, like "8.2", or a whole question, like "7". */
  question: string;
  /** What it asks, in our words. */
  what: string;
  part: CalculusPart;
  /** Marks for the whole main question, when the report gives them. */
  marks?: number;
  /** The common mistake or advice, in our words, from the chief marker's report. */
  tip: string;
  /** Where the tip comes from. */
  tipFrom: string;
  /** The official page for the paper. */
  paperUrl: string;
}

const NOV_2024 = "November 2024";
const NOV_2023 = "November 2023";
const REPORT_2024 = "the Eastern Cape chief marker's report on November 2024 Paper 1";
const REPORT_2023 = "the Eastern Cape chief marker's report on November 2023 Paper 1";
/** Western Cape Education Department's copy of the national paper. */
const PAPER_2024 = "https://wcedeportal.westerncape.gov.za/eresource/2024-novdec-nsc-mathematics-p1";
/** The Department of Basic Education's page for the November 2023 papers. */
const PAPER_2023 = "https://www.education.gov.za/Curriculum/NationalSeniorCertificate%28NSC%29Examinations/2023NSCNovemberpastpapers.aspx";

export const PAST_PAPER_INDEX: readonly PaperQuestion[] = [
  {
    grade: 12, sitting: NOV_2024, paper: 1, question: "8.1.1", part: "rules", marks: 18,
    what: "differentiating a polynomial with the rules",
    tip: "Most learners got this one. Bring each power down and lower it by one.",
    tipFrom: REPORT_2024, paperUrl: PAPER_2024,
  },
  {
    grade: 12, sitting: NOV_2024, paper: 1, question: "8.1.2", part: "rules", marks: 18,
    what: "differentiating a function with roots and x in the denominator",
    tip: "Rewrite roots and fractions as powers of x first, like one over x squared as x to the minus two, then differentiate.",
    tipFrom: REPORT_2024, paperUrl: PAPER_2024,
  },
  {
    grade: 12, sitting: NOV_2024, paper: 1, question: "8.2", part: "tangent", marks: 18,
    what: "the equation of the tangent to a cubic at x equals 2",
    tip: "The gradient is f dash of 2, but the y value of the point is f of 2. Many learners used f dash of 2 for y.",
    tipFrom: REPORT_2024, paperUrl: PAPER_2024,
  },
  {
    grade: 12, sitting: NOV_2024, paper: 1, question: "8.3.1", part: "first-principles", marks: 18,
    what: "a derivative from first principles",
    tip: "Write out f of x plus h in full by putting x plus h into the function, before you subtract f of x. Many learners skipped that step.",
    tipFrom: REPORT_2024, paperUrl: PAPER_2024,
  },
  {
    grade: 12, sitting: NOV_2024, paper: 1, question: "9", part: "cubic", marks: 8,
    what: "a cubic graph: where it decreases, the x-intercepts of f dash, where it is concave up, and values of k",
    tip: "Concave up is where f double dash is positive. Many learners mixed up concave up and concave down.",
    tipFrom: REPORT_2024, paperUrl: PAPER_2024,
  },
  {
    grade: 12, sitting: NOV_2024, paper: 1, question: "10", part: "rates", marks: 8,
    what: "speed and distance using the derivative",
    tip: "Check whether the formula you're given is distance or speed before you differentiate. The last part asks you to work back from a derivative to the original function.",
    tipFrom: REPORT_2024, paperUrl: PAPER_2024,
  },
  {
    grade: 12, sitting: NOV_2023, paper: 1, question: "7", part: "first-principles",
    what: "a derivative from first principles, then with the rules",
    tip: "Notation carries marks: start with f dash of x equals the limit, keep writing the limit until you let h go to zero, and never put an equals sign between the limit and the fraction.",
    tipFrom: REPORT_2023, paperUrl: PAPER_2023,
  },
  {
    grade: 12, sitting: NOV_2023, paper: 1, question: "8", part: "cubic",
    what: "a cubic: turning points, point of inflection, a tangent and the sketch",
    tip: "Write f dash of x equals zero before you solve for the turning points. That line carries a mark.",
    tipFrom: REPORT_2023, paperUrl: PAPER_2023,
  },
  {
    grade: 12, sitting: NOV_2023, paper: 1, question: "9", part: "optimisation",
    what: "an area problem, minimised with the derivative",
    tip: "First build the area as a formula in x from the shape, then differentiate and set it to zero. A length can't be negative.",
    tipFrom: REPORT_2023, paperUrl: PAPER_2023,
  },
];

/** Kopallo's own practice in the style of a past-paper question. */
export interface StylePractice {
  part: CalculusPart;
  /** The question, as said aloud. */
  question: string;
  /** The answer, as said aloud. */
  answer: string;
  /** How it is checked. */
  check:
    | { kind: "derivative"; f: string; answer: string }
    | { kind: "tangent"; f: string; at: number; gradient: number; intercept: number }
    | { kind: "stationary"; f: string; xs: number[] };
}

export const STYLE_PRACTICE: readonly StylePractice[] = [
  {
    part: "rules",
    question: "Differentiate f of x equals 2 x cubed minus 5 x squared plus 4.",
    answer: "f dash of x equals 6 x squared minus 10 x.",
    check: { kind: "derivative", f: "2x^3 - 5x^2 + 4", answer: "6x^2 - 10x" },
  },
  {
    part: "rules",
    question: "Differentiate y equals 3 over x squared plus the square root of x.",
    answer: "Write it as 3 x to the minus 2 plus x to the half. Then y dash equals minus 6 x to the minus 3 plus a half x to the minus a half.",
    check: { kind: "derivative", f: "3/x^2 + sqrt(x)", answer: "-6x^(-3) + 0.5x^(-0.5)" },
  },
  {
    part: "first-principles",
    question: "Use first principles to find f dash of x for f of x equals minus 3 x squared.",
    answer: "f of x plus h is minus 3 x squared minus 6 x h minus 3 h squared. The limit comes to f dash of x equals minus 6 x.",
    check: { kind: "derivative", f: "-3x^2", answer: "-6x" },
  },
  {
    part: "tangent",
    question: "Find the equation of the tangent to f of x equals x cubed minus 2 x at x equals 2.",
    answer: "f of 2 is 4 and f dash of 2 is 10, so y equals 10 x minus 16.",
    check: { kind: "tangent", f: "x^3 - 2x", at: 2, gradient: 10, intercept: -16 },
  },
  {
    part: "cubic",
    question: "Find the x values of the turning points of f of x equals x cubed minus 3 x squared minus 9 x plus 5.",
    answer: "f dash of x equals 3 x squared minus 6 x minus 9, which is zero at x equals minus 1 and x equals 3.",
    check: { kind: "stationary", f: "x^3 - 3x^2 - 9x + 5", xs: [-1, 3] },
  },
];

const SAMPLE_XS = [-2.5, -1.3, 0.7, 1.9, 3.1];
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-7 * Math.max(1, Math.abs(a), Math.abs(b));

function value(expr: string, x: number): number {
  const v = math.evaluate(expr, { x });
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`not a number at x = ${x}`);
  return v;
}

/** True when the practice item's stated answer really follows from its function. */
export function practiceChecks(item: StylePractice): boolean {
  try {
    const c = item.check;
    const d = math.derivative(c.f, "x").toString();
    if (c.kind === "derivative") {
      const xs = SAMPLE_XS.filter((x) => x > 0 || !/sqrt|\^\(?-?0\.5/.test(c.f + c.answer));
      return xs.length > 0 && xs.every((x) => near(value(d, x), value(c.answer, x)));
    }
    if (c.kind === "tangent") {
      const y = value(c.f, c.at);
      const m = value(d, c.at);
      return near(m, c.gradient) && near(y - m * c.at, c.intercept);
    }
    return c.xs.length > 0 && c.xs.every((x) => near(value(d, x), 0));
  } catch {
    return false;
  }
}

/** Words the learner might use, for each part of calculus. */
const PART_WORDS: Record<CalculusPart, RegExp> = {
  "first-principles": /first principle/,
  tangent: /tangent/,
  cubic: /cubic|turning point|concav|inflection|sketch/,
  optimisation: /optimi[sz]|maxim|minim|area/,
  rates: /rate|speed|distance|velocity/,
  rules: /rule|differentiat|derivative|power/,
};
const CALCULUS_WORDS = /calculus|differen|derivat|first principle|tangent|cubic|turning point|concav|inflection|optimi[sz]|rate of change|gradient/;

export interface PaperRequest {
  grade: number | null;
  topic: string;
  term: string | null;
}

export type PaperResult =
  | { kind: "found"; questions: PaperQuestion[]; practice: StylePractice[] }
  | { kind: "not-grade-12"; grade: number }
  | { kind: "not-indexed"; topic: string };

/** Finds indexed past-paper questions and checked style practice for a topic. */
export function findPastPapers(req: PaperRequest): PaperResult {
  if (req.grade !== null && req.grade !== 12) return { kind: "not-grade-12", grade: req.grade };
  const topic = req.topic.toLowerCase();
  if (!CALCULUS_WORDS.test(topic)) return { kind: "not-indexed", topic: req.topic };
  const parts = (Object.keys(PART_WORDS) as CalculusPart[]).filter((p) => PART_WORDS[p].test(topic));
  const wanted = (p: CalculusPart) => parts.length === 0 || parts.includes(p);
  const practice = STYLE_PRACTICE.filter((p) => wanted(p.part) && practiceChecks(p));
  if (parts.length) return { kind: "found", questions: PAST_PAPER_INDEX.filter((q) => wanted(q.part)), practice };
  // Calculus in general: one question for each part, so the learner can pick.
  const seen = new Set<CalculusPart>();
  const questions = PAST_PAPER_INDEX.filter((q) => !seen.has(q.part) && seen.add(q.part));
  return { kind: "found", questions, practice };
}

/** Which term the learner named, if any, as 1 to 4. */
export function termOf(text: string | null): number | null {
  if (!text) return null;
  const m = /([1-4])|\b(one|two|three|four)\b/i.exec(text);
  if (!m) return null;
  return m[1] ? Number(m[1]) : ["one", "two", "three", "four"].indexOf(m[2].toLowerCase()) + 1;
}

function marksWords(q: PaperQuestion): string {
  return q.marks ? ` (question ${q.question.split(".")[0]} is worth ${q.marks} marks)` : "";
}

/** The tool's answer to the tutor: what to say, and how. */
export function pastPaperWords(result: PaperResult, term: number | null, canText: boolean): string {
  if (result.kind === "not-grade-12") {
    return `Kopallo's past-paper list covers Grade 12 calculus for now, and calculus is a Grade 12 topic. Tell the learner honestly that you don't have Grade ${result.grade} past papers yet, then offer to practise their topic with your own questions, which you check.`;
  }
  if (result.kind === "not-indexed") {
    return "Kopallo's past-paper list covers Grade 12 calculus for now. Tell the learner honestly that you don't have past-paper questions on that topic yet, then offer to practise it with your own questions, which you check.";
  }
  const lines: string[] = [];
  if (term !== null && term !== 4) {
    lines.push(
      `Term ${term} tests are set by schools or provinces, so there's no national term ${term} paper to fetch. Say so, then offer real questions from the national November finals, which cover the same calculus.`,
    );
  }
  lines.push("Real questions, from Grade 12 Mathematics Paper 1:");
  for (const q of result.questions.slice(0, 6)) {
    lines.push(`- ${q.sitting}, question ${q.question}${marksWords(q)}: ${q.what}. Markers' tip, from ${q.tipFrom}: ${q.tip}`);
  }
  lines.push(
    "Offer one question at a time. Say the sitting, paper and question number aloud. You don't have the question's words: ask them to read it out from their copy of the paper" +
      (canText ? ", or offer to text them the official link (call this tool again with text_link true)." : ".") +
      " Never make up a past-paper question or its answer. Check their working with check_working, and share the markers' tip when they reach that step.",
  );
  if (result.practice.length) {
    lines.push("If they have no copy, or want more, use Kopallo's own practice in the same style. Say it's Kopallo's question, not from a past paper:");
    for (const p of result.practice.slice(0, 3)) lines.push(`- Question: ${p.question} Answer, checked: ${p.answer}`);
  }
  return lines.join("\n");
}

/** The text with the official link, kept to one short message. */
export function paperLinkText(q: PaperQuestion): string {
  return `Kopallo: the official Grade 12 Maths Paper 1, ${q.sitting}. Try question ${q.question}: ${q.paperUrl}`;
}

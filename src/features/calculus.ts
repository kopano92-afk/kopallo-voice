import { all, create } from "mathjs";
import type { PracticeItem } from "./studyPack";

/**
 * Grade 12 differential calculus: checking answers, and making questions.
 *
 * The maths checker (checkSteps) checks algebra line by line, so it can't
 * tell whether "f'(x) = 6x - 4" is right for "Differentiate f(x) = 3x^2 - 4x".
 * Live test 6 (Dec 2026) asked for calculus questions and got none: every
 * one the AI wrote was dropped because nothing could check it. This module
 * checks five kinds of calculus question with mathjs, and makes all five in
 * code, so calculus practice never depends on the AI getting answers right:
 *
 *   - derivatives by the rules ("Differentiate f(x) = ...", "Determine dy/dx if y = ...")
 *   - first principles ("Determine f'(x) from first principles if f(x) = ...")
 *   - tangents ("... equation of the tangent to f(x) = ... at x = 2", answer y = mx + c)
 *   - stationary (turning) points: x-values, or coordinates like (1; 4)
 *   - simple optimisation written with its formula ("Find x that maximises A = x(40 - 2x)")
 *
 * A derivative is compared with the true one at several x values, so any
 * equal form of the answer counts ("6x - 4", "2(3x - 2)").
 */

const math = create(all, {});

export type CalculusKind = "derivatives" | "first_principles" | "tangents" | "stationary_points" | "optimisation" | "mixed";
export const CALCULUS_KINDS: CalculusKind[] = ["derivatives", "first_principles", "tangents", "stationary_points", "optimisation", "mixed"];
export type CalcLevel = "easier" | "standard" | "harder";

export const CALCULUS_NAMES: Record<CalculusKind, string> = {
  derivatives: "derivatives",
  first_principles: "first principles",
  tangents: "tangents",
  stationary_points: "stationary points",
  optimisation: "optimisation",
  mixed: "calculus",
};

// ---------------------------------------------------------------- reading maths

/** Typed maths made ready for mathjs: 3x -> 3*x, x(4 - x) -> x*(4 - x). */
export function forMathjs(expr: string): string {
  return expr
    .replace(/[−–]/g, "-")
    .replace(/√\s*\(/g, "sqrt(")
    .replace(/√\s*([a-z0-9]+)/gi, "sqrt($1)")
    .replace(/(\d)\s*([a-z(])/gi, "$1*$2")
    .replace(/\)\s*([a-z0-9(])/gi, ")*$1")
    .replace(/(^|[^a-z])([a-z])\s*\(/gi, "$1$2*(");
}

const SAMPLES = [-2.3, -1.1, 0.6, 1.7, 2.9];

/** True when two expressions in `v` agree at enough sample points (at least 3 defined). */
export function sameFunction(a: string, b: string, v = "x"): boolean {
  let fa: { evaluate: (scope: Record<string, number>) => unknown };
  let fb: { evaluate: (scope: Record<string, number>) => unknown };
  try {
    fa = math.compile(forMathjs(a) as string);
    fb = math.compile(forMathjs(b) as string);
  } catch {
    return false;
  }
  let compared = 0;
  for (const x of SAMPLES) {
    let va: unknown;
    let vb: unknown;
    try {
      va = fa.evaluate({ [v]: x });
      vb = fb.evaluate({ [v]: x });
    } catch {
      return false;
    }
    if (typeof va !== "number" || typeof vb !== "number" || !Number.isFinite(va) || !Number.isFinite(vb)) continue;
    if (Math.abs(va - vb) > 1e-7 * Math.max(1, Math.abs(va), Math.abs(vb))) return false;
    compared++;
  }
  return compared >= 3;
}

function derivativeText(f: string, v = "x"): string | null {
  try {
    return math.derivative(forMathjs(f), v).toString();
  } catch {
    return null;
  }
}

function valueAt(expr: string, v: string, x: number): number | null {
  try {
    const r = math.evaluate(forMathjs(expr), { [v]: x });
    return typeof r === "number" && Number.isFinite(r) ? r : null;
  } catch {
    return null;
  }
}

/** A number as written in an answer: "3", "-1.5", "1/3", "-2/3". */
function numberIn(text: string): number | null {
  const t = text.trim();
  if (!/^-?\s*\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?$/.test(t)) return null;
  const r = valueAt(t, "x", 0);
  return r;
}

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

const FN_LEFT = /^\s*(?:f\s*\(\s*x\s*\)|g\s*\(\s*x\s*\)|y)\s*=\s*/i;
const DIFF_LEFT = /^\s*(?:[fg]\s*'\s*\(\s*x\s*\)|dy\s*\/\s*dx|y\s*'|d\/dx\s*\(.*?\))\s*=\s*/i;

const DIFF_QUESTION =
  /^\s*(?:differentiate|(?:find|determine)\s+(?:the\s+)?derivative\s+of|(?:find|determine)\s+(?:[fg]\s*'\s*\(\s*x\s*\)|dy\s*\/\s*dx)\s*(?:if|for|when|given)?)\s*:?\s*(?:(?:[fg]\s*\(\s*x\s*\)|y)\s*=\s*)?(.+?)\s*\.?\s*$/i;

/** The function to differentiate and its derivative, when the question asks for one (by the rules or from first principles). */
export function derivativeOf(question: string): { f: string; d: string } | null {
  const q = question.replace(/\s+(?:by\s+)?(?:using\s+)?from\s+first\s+principles\b|\s+(?:by\s+|using\s+)first\s+principles\b/i, "");
  const m = DIFF_QUESTION.exec(q);
  if (!m) return null;
  const f = m[1].replace(/\s+with respect to x$/i, "").trim();
  const d = derivativeText(f);
  return d ? { f, d } : null;
}

const TANGENT = /tangent\s+to\s+(?:the\s+(?:curve|graph)\s+(?:of\s+)?)?(?:[fg]\s*\(\s*x\s*\)\s*=|y\s*=)\s*(.+?)\s+(?:at|where)\s+x\s*=\s*(-?\d+(?:\.\d+)?)\s*\.?\s*$/i;
const STATIONARY = /(?:stationary|turning)\s+points?\s+of\s+(?:[fg]\s*\(\s*x\s*\)\s*=|y\s*=)\s*(.+?)\s*\.?\s*$/i;
const OPTIMISE = /\b(maximi[sz]es?|minimi[sz]es?)\s+[A-Za-z](?:\s*\(\s*([a-z])\s*\))?\s*=\s*(.+?)\s*\.?\s*$/i;

/** The real roots of f' when f' is a polynomial of degree 1 or 2 (null otherwise). */
function derivativeRoots(d: string): number[] | null {
  const at = (x: number) => valueAt(d, "x", x);
  const [m1, z, p1, p2] = [at(-1), at(0), at(1), at(2)];
  if (m1 === null || z === null || p1 === null || p2 === null) return null;
  const A = (p1 + m1) / 2 - z;
  const B = (p1 - m1) / 2;
  const C = z;
  if (!close(A * 4 + B * 2 + C, p2)) return null; // not a quadratic
  if (Math.abs(A) < 1e-9) return Math.abs(B) < 1e-9 ? null : [-C / B];
  const disc = B * B - 4 * A * C;
  if (disc < -1e-9) return [];
  if (Math.abs(disc) <= 1e-9) return [-B / (2 * A)];
  const r = Math.sqrt(disc);
  return [(-B - r) / (2 * A), (-B + r) / (2 * A)].sort((a, b) => a - b);
}

function sameSet(given: number[], want: number[]): boolean {
  if (given.length !== want.length) return false;
  const g = [...given].sort((a, b) => a - b);
  return g.every((v, i) => close(v, want[i]));
}

/**
 * Checks a calculus question's answer. True or false for the five kinds
 * above; null when the question isn't one of them (the algebra checker
 * takes it instead).
 */
export function checkCalculus(item: PracticeItem): boolean | null {
  const q = item.question;
  const a = item.answer.trim();

  const tangent = TANGENT.exec(q);
  if (tangent) {
    const f = tangent[1];
    const k = Number(tangent[2]);
    const d = derivativeText(f);
    const m = d ? valueAt(d, "x", k) : null;
    const y0 = valueAt(f, "x", k);
    if (m === null || y0 === null || !/^\s*y\s*=/i.test(a)) return false;
    return sameFunction(a.replace(/^\s*y\s*=\s*/i, ""), `${m} * (x - (${k})) + ${y0}`);
  }

  const stat = STATIONARY.exec(q);
  if (stat) {
    const f = stat[1];
    const d = derivativeText(f);
    const roots = d ? derivativeRoots(d) : null;
    if (!roots || roots.length === 0) return false;
    if (/coordinates?/i.test(q)) {
      const pairs = [...a.matchAll(/\(\s*([^;,()]+?)\s*[;,]\s*([^;,()]+?)\s*\)/g)];
      if (pairs.length === 0) return false;
      const xs: number[] = [];
      for (const p of pairs) {
        const x = numberIn(p[1]);
        const y = numberIn(p[2]);
        const fy = x === null ? null : valueAt(f, "x", x);
        if (x === null || y === null || fy === null || !close(y, fy)) return false;
        xs.push(x);
      }
      return sameSet(xs, roots);
    }
    const parts = a
      .replace(/x\s*=\s*/gi, " ")
      .split(/\s*(?:\bor\b|\band\b|;|,)\s*/i)
      .map((s) => s.trim())
      .filter(Boolean);
    const xs = parts.map(numberIn);
    if (xs.length === 0 || xs.some((x) => x === null)) return false;
    return sameSet(xs as number[], roots);
  }

  const opt = OPTIMISE.exec(q);
  if (opt) {
    const expr = opt[3];
    const letters = [...forMathjs(expr).matchAll(/(?<![a-z])([a-z])(?![a-z])/gi)].map((m) => m[1]);
    const v = opt[2] ?? letters[0] ?? "x";
    const m = new RegExp(`^\\s*${v}\\s*=\\s*(.+)$`, "i").exec(a);
    const at = m ? numberIn(m[1]) : null;
    let d1: string | null = null;
    let d2: string | null = null;
    try {
      const first = math.derivative(forMathjs(expr), v);
      d1 = first.toString();
      d2 = math.derivative(first, v).toString();
    } catch {
      return false;
    }
    if (at === null || !d1 || !d2) return false;
    const slope = valueAt(d1, v, at);
    const bend = valueAt(d2, v, at);
    if (slope === null || bend === null || Math.abs(slope) > 1e-7) return false;
    return /^maxi/i.test(opt[1]) ? bend < 0 : bend > 0;
  }

  const diff = derivativeOf(q);
  if (diff) return sameFunction(a.replace(DIFF_LEFT, ""), diff.d);
  return null;
}

/** True when a working line is the function rewritten, or its derivative. */
export function derivativeStepOk(step: string, diff: { f: string; d: string }): boolean {
  const right = step.replace(DIFF_LEFT, "").replace(FN_LEFT, "");
  return sameFunction(right, diff.f) || sameFunction(right, diff.d);
}

// ---------------------------------------------------------------- making questions

type Rand = () => number;
type Term = [coef: number, power: number];

function pick(rand: Rand, lo: number, hi: number, notZero = true): number {
  for (;;) {
    const n = lo + Math.floor(rand() * (hi - lo + 1));
    if (!notZero || n !== 0) return n;
  }
}

function oneOf<T>(rand: Rand, xs: T[]): T {
  return xs[Math.floor(rand() * xs.length)];
}

/** A term as written: 3x^2, -x, 5, 4/x, -2/x^2. */
function termText(c: number, p: number, first: boolean): string {
  const sign = c < 0 ? (first ? "-" : "- ") : first ? "" : "+ ";
  const n = Math.abs(c);
  let body: string;
  if (p === 0) body = String(n);
  else if (p > 0) body = `${n === 1 ? "" : n}x${p === 1 ? "" : `^${p}`}`;
  else body = `${n}/x${p === -1 ? "" : `^${-p}`}`;
  return `${sign}${body}`;
}

/** Terms joined, highest power first, zero terms left out. */
export function polyText(terms: Term[]): string {
  // Powers of x from highest down, then 1/x terms, then the constant.
  const rank = (p: number) => (p > 0 ? 100 - p : p < 0 ? 200 - p : 1000);
  const t = terms.filter(([c]) => c !== 0).sort((a, b) => rank(a[1]) - rank(b[1]));
  if (t.length === 0) return "0";
  return t.map(([c, p], i) => termText(c, p, i === 0)).join(" ");
}

const derive = (terms: Term[]): Term[] => terms.filter(([, p]) => p !== 0).map(([c, p]) => [c * p, p - 1]);
const evalTerms = (terms: Term[], x: number) => terms.reduce((s, [c, p]) => s + c * x ** p, 0);

function derivativeItem(rand: Rand, level: CalcLevel): PracticeItem {
  const wording = oneOf(rand, ["Differentiate f(x) =", "Determine f'(x) if f(x) =", "Determine dy/dx if y ="]);
  const left = wording.includes("dy/dx") ? "dy/dx =" : "f'(x) =";
  if (level === "harder" && rand() < 0.5) {
    // A product to expand first.
    const [p, q, r, s] = [pick(rand, 1, 4), pick(rand, -6, 6), pick(rand, 1, 3), pick(rand, -6, 6)];
    const inner = (a: number, b: number) => `(${a === 1 ? "" : a}x ${b < 0 ? "-" : "+"} ${Math.abs(b)})`;
    const d = polyText([
      [2 * p * r, 1],
      [p * s + q * r, 0],
    ]);
    return { question: `${wording} ${inner(p, q)}${inner(r, s)}`, answer: `${left} ${d}` };
  }
  let terms: Term[];
  if (level === "easier") terms = [[pick(rand, 1, 6), 2], [pick(rand, -9, 9), 1], [pick(rand, -9, 9, false), 0]];
  else if (level === "standard") terms = [[pick(rand, -4, 5), 3], [pick(rand, -6, 6), 2], [pick(rand, -9, 9), 1], [pick(rand, -9, 9, false), 0]];
  else terms = [[pick(rand, -3, 4), 4], [pick(rand, -6, 6), 2], [pick(rand, -8, 8), -1], [pick(rand, -9, 9, false), 0]];
  if (level !== "easier" && rand() < 0.4) terms.push([pick(rand, -6, 6), -1 - Math.floor(rand() * 2)]);
  const merged = new Map<number, number>();
  for (const [c, p] of terms) merged.set(p, (merged.get(p) ?? 0) + c);
  const all = [...merged.entries()].map(([p, c]): Term => [c, p]);
  return { question: `${wording} ${polyText(all)}`, answer: `${left} ${polyText(derive(all))}` };
}

function firstPrinciplesItem(rand: Rand, level: CalcLevel): PracticeItem {
  if (level === "harder" && rand() < 0.4) {
    const k = pick(rand, -6, 6);
    return { question: `Determine f'(x) from first principles if f(x) = ${k}/x`, answer: `f'(x) = ${-k}/x^2` };
  }
  const terms: Term[] =
    level === "easier"
      ? [[pick(rand, -4, 5), 2]]
      : [[pick(rand, -4, 5), 2], [pick(rand, -7, 7), 1], [pick(rand, -9, 9, false), 0]];
  return { question: `Determine f'(x) from first principles if f(x) = ${polyText(terms)}`, answer: `f'(x) = ${polyText(derive(terms))}` };
}

function tangentItem(rand: Rand, level: CalcLevel): PracticeItem {
  const terms: Term[] =
    level === "harder"
      ? [[pick(rand, -2, 2), 3], [pick(rand, -4, 4), 2], [pick(rand, -6, 6), 1], [pick(rand, -6, 6, false), 0]]
      : [[pick(rand, -3, 4), 2], [pick(rand, -6, 6), 1], [pick(rand, -6, 6, false), 0]];
  const k = pick(rand, level === "easier" ? 1 : -3, 3);
  const m = evalTerms(derive(terms), k);
  const c = evalTerms(terms, k) - m * k;
  return {
    question: `Determine the equation of the tangent to f(x) = ${polyText(terms)} at x = ${k}`,
    answer: `y = ${polyText([
      [m, 1],
      [c, 0],
    ])}`,
  };
}

function stationaryItem(rand: Rand, level: CalcLevel): PracticeItem {
  if (level === "easier") {
    const [a, h] = [pick(rand, 1, 3) * (rand() < 0.3 ? -1 : 1), pick(rand, -5, 5)];
    const terms: Term[] = [[a, 2], [-2 * a * h, 1], [pick(rand, -9, 9, false), 0]];
    return { question: `Find the x-value of the turning point of f(x) = ${polyText(terms)}`, answer: `x = ${h}` };
  }
  // f'(x) = 3a(x - p)(x - q): a cubic with whole-number turning points.
  let p = pick(rand, -4, 4, false);
  let q = pick(rand, -4, 4, false);
  while (q === p) q = pick(rand, -4, 4, false);
  if (p > q) [p, q] = [q, p];
  const a = (p + q) % 2 === 0 ? oneOf(rand, [1, -1, 2]) : oneOf(rand, [2, -2]);
  const terms: Term[] = [[a, 3], [(-3 * a * (p + q)) / 2, 2], [3 * a * p * q, 1], [pick(rand, -9, 9, false), 0]];
  const f = polyText(terms);
  if (level === "harder") {
    return {
      question: `Find the coordinates of the turning points of f(x) = ${f}`,
      answer: `(${p}; ${evalTerms(terms, p)}) and (${q}; ${evalTerms(terms, q)})`,
    };
  }
  return { question: `Find the x-values of the stationary points of f(x) = ${f}`, answer: `x = ${p} or x = ${q}` };
}

function optimisationItem(rand: Rand, level: CalcLevel): PracticeItem {
  const kind = level === "harder" ? oneOf(rand, [0, 1, 2, 3]) : oneOf(rand, [0, 1, 2]);
  if (kind === 0) {
    const P = oneOf(rand, [16, 20, 24, 28, 32, 36, 40]);
    return { question: `A rectangle's perimeter is ${P} cm. Find x that maximises A = x(${P / 2} - x)`, answer: `x = ${P / 4}` };
  }
  if (kind === 1) {
    const L = oneOf(rand, [20, 24, 32, 40, 48, 60, 80]);
    return { question: `${L} m of fencing makes three sides of a pen. Find x that maximises A = x(${L} - 2x)`, answer: `x = ${L / 4}` };
  }
  if (kind === 2) {
    const u = oneOf(rand, [10, 20, 30]);
    return { question: `A ball is thrown up. Find t that maximises h(t) = ${u}t - 5t^2`, answer: `t = ${u / 10}` };
  }
  const s = oneOf(rand, [12, 18, 24, 30]);
  return {
    question: `A box is made by cutting x cm squares from the corners of a ${s} cm square sheet. Find x that maximises V = x(${s} - 2x)^2`,
    answer: `x = ${s / 6}`,
  };
}

const MAKERS: Record<Exclude<CalculusKind, "mixed">, (rand: Rand, level: CalcLevel) => PracticeItem> = {
  derivatives: derivativeItem,
  first_principles: firstPrinciplesItem,
  tangents: tangentItem,
  stationary_points: stationaryItem,
  optimisation: optimisationItem,
};
const MIX: Exclude<CalculusKind, "mixed">[] = ["derivatives", "first_principles", "tangents", "stationary_points", "optimisation"];

/** `count` different calculus questions of `kind`, each checked; "mixed" goes through the kinds in turn. */
export function makeCalculus(kind: CalculusKind, count: number, level: CalcLevel = "standard", rand: Rand = Math.random): PracticeItem[] {
  const seen = new Set<string>();
  const out: PracticeItem[] = [];
  for (let tries = 0; out.length < count && tries < count * 30; tries++) {
    const k = kind === "mixed" ? MIX[out.length % MIX.length] : kind;
    const item = MAKERS[k](rand, level);
    if (seen.has(item.question)) continue;
    seen.add(item.question);
    if (checkCalculus(item) === true) out.push(item);
  }
  return out;
}

/** The calculus kind a learner's words ask for, if any. */
export function calculusKindIn(text: string): CalculusKind | null {
  const t = text.toLowerCase();
  if (/first principles?/.test(t)) return "first_principles";
  if (/\btangents?\b/.test(t)) return "tangents";
  if (/\b(?:stationary|turning) points?\b|\bcubic/.test(t)) return "stationary_points";
  if (/\boptimi[sz]/.test(t) || /\bmaxim|\bminim/.test(t)) return "optimisation";
  if (/\bderivatives?\b|\bdifferentiat|\bpower rule\b|\bdy ?\/ ?dx\b/.test(t)) return "derivatives";
  if (/\bcalculus\b/.test(t)) return "mixed";
  return null;
}

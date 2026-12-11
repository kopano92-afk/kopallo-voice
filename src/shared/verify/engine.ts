/**
 * Kopallo's step checker.
 *
 * The AI reads a learner's working; this file decides, with plain numerical
 * maths and no AI, whether each line follows from the line before it. Because
 * it runs without a network, the same checks work offline in the browser.
 *
 * What it can check:
 *  - expression → expression (simplifying, expanding, factorising)
 *  - equation → equation (same solutions, in one or more variables)
 *  - equation → answer list ("x = 2 or x = -3")
 * Anything else comes back as "unverifiable" rather than as a guess.
 */
import { create, all, type MathNode, type EvalFunction } from "mathjs";
import { normalizeLine, splitAnswerList } from "./normalize";

const math = create(all, {});

const CONSTANTS = new Set(["pi", "e", "i", "Infinity", "NaN", "true", "false"]);

export type StepKind = "expression" | "equation" | "answers" | "unsupported";
export type StepStatus = "start" | "ok" | "error" | "unverifiable" | "unreadable";

export interface StepResult {
  index: number;
  input: string;
  normalized: string;
  kind: StepKind | null;
  status: StepStatus;
  /** Plain-English reason, written for the tutor model to rephrase. */
  message: string;
  detail?: {
    expected?: number[];
    got?: number[];
    variable?: string;
  };
}

export interface CheckResult {
  steps: StepResult[];
  /** Index of the first step that does not follow, or null. */
  firstError: number | null;
  /** True when every step after the first was checked and is correct. */
  allVerified: boolean;
}

interface ParsedStep {
  kind: StepKind;
  /** expression: the expression; equation: lhs - rhs */
  f?: EvalFunction;
  /** equation identity chain: both sides */
  sides?: [EvalFunction, EvalFunction];
  vars: string[];
  answers?: { variable: string; values: number[] };
  numbers: number[];
}

// ---------------------------------------------------------------------------
// Parsing

function collectVariables(node: MathNode): string[] {
  const found = new Set<string>();
  node.traverse((n, path, parent) => {
    if (n.type !== "SymbolNode") return;
    if (parent && parent.type === "FunctionNode" && path === "fn") return;
    const name = (n as unknown as { name: string }).name;
    if (!CONSTANTS.has(name)) found.add(name);
  });
  return [...found].sort();
}

function collectNumbers(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/-?\d+(?:\.\d+)?/g)) {
    const v = Number(m[0]);
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

function parseExpression(text: string): { node: MathNode; vars: string[] } {
  const node = math.parse(text);
  return { node, vars: collectVariables(node) };
}

function parseStep(raw: string): ParsedStep {
  let text = normalizeLine(raw);
  if (/[<>≤≥≠]/.test(text)) {
    return { kind: "unsupported", vars: [], numbers: [] };
  }
  const numbers = collectNumbers(text);

  // "= 2x + 6" continues an expression chain.
  if (text.startsWith("=")) text = text.slice(1).trim();

  const list = splitAnswerList(text);
  if (list) {
    const values: number[] = [];
    let variable: string | null = null;
    for (const part of list) {
      const m = part.split("=");
      if (m.length !== 2) throw new Error(`Could not read "${part}" as an answer`);
      const name = m[0].trim();
      if (!/^[A-Za-z]\w*$/.test(name)) throw new Error(`Could not read "${part}" as an answer`);
      if (variable && variable !== name) throw new Error("The answers use different letters");
      variable = name;
      const value = math.evaluate(m[1].trim());
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`"${m[1].trim()}" is not a number`);
      }
      values.push(value);
    }
    return { kind: "answers", answers: { variable: variable!, values }, vars: [variable!], numbers };
  }

  const pieces = text.split("=");
  if (pieces.some((piece, k) => piece.trim() === "" && !(k === 0 && pieces.length === 1))) {
    throw new Error("an equals sign has nothing on one side");
  }
  if (pieces.length > 2) {
    // A chain like "2(x+3) = 2x + 6 = 6 + 2x": treat each side as an expression
    // and check them in order by keeping only the last expression.
    const last = pieces[pieces.length - 1].trim();
    const { node, vars } = parseExpression(last);
    return { kind: "expression", f: node.compile(), vars, numbers };
  }

  if (pieces.length === 2) {
    const left = parseExpression(pieces[0].trim() || "0");
    const right = parseExpression(pieces[1].trim() || "0");
    const diff = new math.OperatorNode("-", "subtract", [
      new math.ParenthesisNode(left.node),
      new math.ParenthesisNode(right.node),
    ]);
    const vars = [...new Set([...left.vars, ...right.vars])].sort();
    return {
      kind: "equation",
      f: diff.compile(),
      sides: [left.node.compile(), right.node.compile()],
      vars,
      numbers,
    };
  }

  const { node, vars } = parseExpression(text);
  return { kind: "expression", f: node.compile(), vars, numbers };
}

// ---------------------------------------------------------------------------
// Numerical helpers

/** Small seeded generator so a check gives the same answer every time. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function evalReal(f: EvalFunction, scope: Record<string, number>): number | null {
  try {
    const v = f.evaluate({ ...scope });
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "boolean") return null;
    return null;
  } catch {
    return null;
  }
}

function close(a: number, b: number, rel = 1e-7): boolean {
  return Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b));
}

function samplePoints(vars: string[], count: number, seed: number): Record<string, number>[] {
  const r = rng(seed);
  const pts: Record<string, number>[] = [];
  for (let k = 0; k < count; k++) {
    const p: Record<string, number> = {};
    for (const v of vars) {
      // Avoid whole numbers, where special cases (division by zero) hide.
      p[v] = (r() * 2 - 1) * 9.7 + 0.1234567;
    }
    pts.push(p);
  }
  return pts;
}

function expressionsEqual(a: EvalFunction, b: EvalFunction, vars: string[]): boolean | null {
  const pts = samplePoints(vars, 40, 7);
  let compared = 0;
  for (const p of pts) {
    const x = evalReal(a, p);
    const y = evalReal(b, p);
    if (x === null || y === null) continue;
    compared++;
    if (!close(x, y)) return false;
  }
  return compared >= 8 ? true : null;
}

/** Real roots of g(t) on [lo, hi], plus any candidate values that are roots. */
function findRoots(g: (t: number) => number | null, candidates: number[], lo = -60, hi = 60): number[] {
  const n = 6000;
  const step = (hi - lo) / n;
  const roots: number[] = [];
  const add = (t: number) => {
    const v = g(t);
    if (v === null || Math.abs(v) > 1e-6 * Math.max(1, Math.abs(t))) return;
    if (!roots.some((r) => close(r, t, 1e-6))) roots.push(t);
  };

  let prevT = lo;
  let prevV = g(lo);
  const vals: (number | null)[] = [prevV];
  for (let k = 1; k <= n; k++) {
    const t = lo + k * step;
    const v = g(t);
    vals.push(v);
    if (v !== null && v === 0) add(t);
    if (prevV !== null && v !== null && prevV * v < 0) {
      let a = prevT;
      let b = t;
      let fa = prevV;
      for (let it = 0; it < 80; it++) {
        const m = (a + b) / 2;
        const fm = g(m);
        if (fm === null) break;
        if (fa * fm <= 0) b = m;
        else {
          a = m;
          fa = fm;
        }
      }
      add((a + b) / 2); // rejected if it was a pole, not a root
    }
    prevT = t;
    prevV = v;
  }

  // Double roots (the graph touches zero without crossing).
  for (let k = 1; k < n; k++) {
    const l = vals[k - 1];
    const c = vals[k];
    const r = vals[k + 1];
    if (l === null || c === null || r === null) continue;
    if (Math.abs(c) < Math.abs(l) && Math.abs(c) <= Math.abs(r) && Math.abs(c) < 1e-2) {
      let a = lo + (k - 1) * step;
      let b = lo + (k + 1) * step;
      for (let it = 0; it < 100; it++) {
        const m1 = a + (b - a) / 3;
        const m2 = b - (b - a) / 3;
        const f1 = g(m1);
        const f2 = g(m2);
        if (f1 === null || f2 === null) break;
        if (Math.abs(f1) < Math.abs(f2)) b = m2;
        else a = m1;
      }
      add((a + b) / 2);
    }
  }

  for (const c of candidates) add(c);
  return roots.map((t) => (Math.abs(t - Math.round(t)) < 1e-7 ? Math.round(t) : t)).sort((x, y) => x - y);
}

function sameSet(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((x) => b.some((y) => close(x, y, 1e-6)));
}

function fmt(values: number[]): string {
  if (values.length === 0) return "no real solution";
  return values.map((v) => String(Number(v.toPrecision(8)))).join(", ");
}

/** Root sets of two equations in `variable`, with the other variables fixed at `fixed`. */
function rootsIn(step: ParsedStep, variable: string, fixed: Record<string, number>, candidates: number[]) {
  const f = step.f!;
  return findRoots((t) => evalReal(f, { ...fixed, [variable]: t }), candidates);
}

// ---------------------------------------------------------------------------
// Comparing two steps

function compare(prev: ParsedStep, cur: ParsedStep, candidates: number[]): Omit<StepResult, "index" | "input" | "normalized"> {
  const kind = cur.kind;

  if (prev.kind === "unsupported" || cur.kind === "unsupported") {
    return { kind, status: "unverifiable", message: "Inequalities are not checked yet." };
  }

  if (prev.kind === "expression" && cur.kind === "expression") {
    const vars = [...new Set([...prev.vars, ...cur.vars])];
    const same = expressionsEqual(prev.f!, cur.f!, vars);
    if (same === null) return { kind, status: "unverifiable", message: "This line could not be evaluated." };
    return same
      ? { kind, status: "ok", message: "This line is equal to the line before." }
      : { kind, status: "error", message: "This line is not equal to the line before it." };
  }

  if (prev.kind === "expression" && cur.kind === "equation") {
    // "2(x+3) = 2x + 6" written under "2(x+3)": both sides must equal the line before.
    const vars = [...new Set([...prev.vars, ...cur.vars])];
    const l = expressionsEqual(prev.f!, cur.sides![0], vars);
    const r = expressionsEqual(prev.f!, cur.sides![1], vars);
    if (l === null || r === null) return { kind, status: "unverifiable", message: "This line could not be evaluated." };
    return l && r
      ? { kind, status: "ok", message: "Both sides are equal to the line before." }
      : { kind, status: "error", message: "This line is not equal to the line before it." };
  }

  if (prev.kind === "equation" && (cur.kind === "equation" || cur.kind === "answers")) {
    const shared = cur.kind === "answers"
      ? [cur.answers!.variable]
      : prev.vars.filter((v) => cur.vars.includes(v));
    const variable = cur.kind === "answers" ? cur.answers!.variable : shared[0] ?? prev.vars[0];
    if (!variable || !prev.vars.includes(variable)) {
      return { kind, status: "error", message: "This line is about a different letter from the line before." };
    }
    const others = [...new Set([...prev.vars, ...cur.vars])].filter((v) => v !== variable);

    if (cur.kind === "answers") {
      if (others.length > 0) {
        return { kind, status: "unverifiable", message: "The answer still depends on other letters." };
      }
      const expected = rootsIn(prev, variable, {}, [...candidates, ...cur.answers!.values]);
      const got = [...cur.answers!.values].sort((x, y) => x - y);
      if (sameSet(expected, got)) {
        return { kind, status: "ok", message: "These are exactly the solutions.", detail: { expected, got, variable } };
      }
      const missing = expected.filter((x) => !got.some((y) => close(x, y, 1e-6)));
      const extra = got.filter((x) => !expected.some((y) => close(x, y, 1e-6)));
      const parts: string[] = [];
      if (extra.length) parts.push(`${fmt(extra)} does not solve the line before`);
      if (missing.length) parts.push(`the solution ${fmt(missing)} is missing`);
      return { kind, status: "error", message: `${variable}: ${parts.join(", and ")}.`, detail: { expected, got, variable } };
    }

    // equation → equation: compare solution sets for several values of the other letters.
    const tries = others.length ? samplePoints(others, 6, 11) : [{}];
    for (const fixed of tries) {
      const expected = rootsIn(prev, variable, fixed, candidates);
      const got = rootsIn(cur, variable, fixed, candidates);
      if (!sameSet(expected, got)) {
        const message = others.length
          ? "This line does not have the same solutions as the line before."
          : `The line before has ${variable} = ${fmt(expected)}, but this line gives ${variable} = ${fmt(got)}.`;
        return { kind, status: "error", message, detail: others.length ? { variable } : { expected, got, variable } };
      }
    }
    return { kind, status: "ok", message: "This line has the same solutions as the line before." };
  }

  if (prev.kind === "answers") {
    return { kind, status: "unverifiable", message: "Working after the final answer is not checked." };
  }

  return { kind, status: "unverifiable", message: "This kind of step is not checked yet." };
}

// ---------------------------------------------------------------------------
// Public API

export function checkSteps(lines: string[]): CheckResult {
  const steps: StepResult[] = [];
  const parsed: (ParsedStep | null)[] = [];
  const candidates: number[] = [];

  lines.forEach((input, index) => {
    const normalized = normalizeLine(input);
    let p: ParsedStep | null = null;
    try {
      p = parseStep(input);
      candidates.push(...p.numbers);
    } catch (err) {
      steps.push({
        index,
        input,
        normalized,
        kind: null,
        status: "unreadable",
        message: err instanceof Error ? `Could not read this line: ${err.message}` : "Could not read this line.",
      });
      parsed.push(null);
      return;
    }
    parsed.push(p);

    const prevIndex = (() => {
      for (let k = index - 1; k >= 0; k--) if (parsed[k]) return k;
      return -1;
    })();

    if (prevIndex === -1) {
      steps.push({ index, input, normalized, kind: p.kind, status: "start", message: "Starting line." });
      return;
    }
    const result = compare(parsed[prevIndex]!, p, candidates);
    steps.push({ index, input, normalized, ...result });
  });

  const firstErrorStep = steps.find((s) => s.status === "error");
  const checked = steps.filter((s) => s.status !== "start");
  return {
    steps,
    firstError: firstErrorStep ? firstErrorStep.index : null,
    allVerified: checked.length > 0 && checked.every((s) => s.status === "ok"),
  };
}

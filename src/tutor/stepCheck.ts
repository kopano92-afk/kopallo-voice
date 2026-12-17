import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { checkSteps } from "../shared/verify/engine";
import { withoutNotes } from "./toolPick";

/**
 * Checks the maths a learner says out loud, on every turn, in code.
 *
 * On a phone call a learner says one step at a time ("two x equals seven"),
 * so a turn rarely has the "two or more lines of working" that made the AI
 * call check_working. In live test 4 (Dec 2026) Kopallo praised wrong steps
 * and the learner had to point out their own mistakes. So before the AI
 * answers, this file:
 *
 *  1. turns the spoken words into maths ("two x plus three equals eleven" →
 *     "2x + 3 = 11"; transcripts that already have digits work too);
 *  2. finds the problem being worked on: the newest line, from Kopallo or the
 *     learner, that says "solve", "factorise", "question" and the like next
 *     to an equation or expression;
 *  3. checks each step the learner just said against that problem with the
 *     same exact checker as check_working. A correct step has the same
 *     solutions as the problem (or, for factorising, the same value), so a
 *     slip anywhere shows up, whatever order the steps come in;
 *  4. tells the AI the result in a note for this request only, so it can't
 *     praise a wrong step. A step it can't read is left to the AI.
 *
 * Nothing is stored or logged but counts.
 */

const ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

/** Turns runs of number words into digits: "twenty five" → "25", "three point five" → "3.5". */
function numbersToDigits(words: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  const isNum = (w: string | undefined) => w !== undefined && (w in ONES || w in TENS || w === "hundred");
  while (i < words.length) {
    const w = words[i];
    if (!isNum(w) || w === "hundred") {
      out.push(w);
      i++;
      continue;
    }
    let total = 0;
    let current = 0;
    while (i < words.length && isNum(words[i])) {
      const n = words[i];
      if (n === "hundred") current = (current || 1) * 100;
      else if (n in TENS) current += TENS[n];
      else current += ONES[n];
      i++;
      if (words[i] === "and" && isNum(words[i + 1]) && words[i - 1] === "hundred") i++;
    }
    total += current;
    let text = String(total);
    if (words[i] === "point" && /^\d$/.test(String(ONES[words[i + 1]] ?? ""))) {
      i++;
      let decimals = "";
      while (i < words.length && words[i] in ONES && ONES[words[i]] < 10) decimals += String(ONES[words[i++]]);
      text += `.${decimals}`;
    }
    // "three and a half" → 3.5
    if (words[i] === "and" && words[i + 1] === "a" && (words[i + 2] === "half" || words[i + 2] === "quarter")) {
      text = String(total + (words[i + 2] === "half" ? 0.5 : 0.25));
      i += 3;
    }
    out.push(text);
  }
  return out;
}

const PHRASES: [RegExp, string][] = [
  [/\bis (?:the )?same as\b|\bis equal to\b|\bequals? to\b|\bequals\b|\bequal\b/g, " = "],
  [/\bmultiplied by\b|\btimes\b/g, " * "],
  [/\bdivided by\b/g, " / "],
  [/\bplus\b|\badd\b/g, " + "],
  [/\bminus\b|\btake away\b|\bnegative\b/g, " - "],
  [/\bsquared\b/g, " ^ 2 "],
  [/\bcubed\b/g, " ^ 3 "],
  [/\bto the power of\b|\bto the\b(?= \d)/g, " ^ "],
  // "close" before "open", so "close bracket open bracket" reads as ") (".
  [/\bclos(?:e|ing) brackets?\b|\bclose parenthes[ie]s\b/g, " ) "],
  [/\bopen(?:ing)? brackets?\b|\bopen parenthes[ie]s\b/g, " ( "],
  [/(\d) over (?=\d)/g, "$1 / "],
  [/\bex\b/g, " x "],
];

const MATH_TOKEN = /^(?:\d+(?:\.\d+)?[xy]?|[xy]|[-+*/^()=]|\d+\(|\)\(|[xy]\^\d+)$/;

/**
 * The maths in one spoken line: each run of maths words with an "=" in it
 * (or, with `expressions`, a run with a letter and an operator in it).
 */
export function spokenMath(text: string, expressions = false): string[] {
  let s = ` ${text.toLowerCase()} `
    .replace(/[’`]/g, "'")
    .replace(/[−–—]/g, "-")
    .replace(/×/g, " * ")
    .replace(/÷/g, " / ")
    .replace(/²/g, " ^ 2 ")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/[?!,;:]/g, " ")
    .replace(/\.(?=\s|$)/g, " ");
  s = numbersToDigits(s.split(/\s+/).filter(Boolean)).join(" ");
  s = ` ${s} `;
  for (const [re, to] of PHRASES) s = s.replace(re, to);
  // "x is 4", "the answer is 4": an answer said with "is".
  s = s.replace(/\b([xy]) is (?=-?\s*\d)/g, "$1 = ");
  s = s.replace(/([-+*/^()=])/g, " $1 ");
  // "2 x" → "2x"
  s = s.replace(/\b(\d+(?:\.\d+)?) ([xy])\b/g, "$1$2");
  const words = s.split(/\s+/).filter(Boolean);

  const runs: string[][] = [];
  let run: string[] = [];
  for (const w of words) {
    if (MATH_TOKEN.test(w)) run.push(w);
    else {
      if (run.length) runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);

  const out: string[] = [];
  for (const r of runs) {
    // Trim operators left hanging at either end ("so - 2x = 8" keeps the minus only before a number or letter).
    while (r.length && /^[+*/^=)]$/.test(r[0])) r.shift();
    while (r.length && /^[-+*/^=(]$/.test(r[r.length - 1])) r.pop();
    const line = r.join(" ").replace(/\( /g, "(").replace(/ \)/g, ")");
    const equals = (line.match(/=/g) ?? []).length;
    const hasLetter = /[xy]/.test(line);
    if (equals === 1) {
      const [l, rhs] = line.split("=").map((p) => p.trim());
      if (l && rhs && (hasLetter || /\d/.test(l))) out.push(line);
    } else if (equals === 0 && expressions && hasLetter && /[-+*/^(]/.test(line) && r.length >= 3) {
      out.push(line);
    }
  }
  return out;
}

/** Words that mark a line as the problem being worked on, not a step. */
const PROBLEM_WORDS =
  /\b(?:solve|factori[sz]e|simplify|expand|question|problem|exercise|homework|work out|find (?:x|y|the value)|help (?:me )?with|stuck on|how do (?:i|you) do|try this|try (?:the )?next|next one|number \d+)\b/;

function textOf(m: MessageParam): string {
  if (typeof m.content === "string") return m.content;
  return m.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
}

export interface Problem {
  line: string;
  /** "equation" when it has an "=", else "expression". */
  kind: "equation" | "expression";
}

function problemIn(text: string): Problem | null {
  const plain = text.toLowerCase();
  if (!PROBLEM_WORDS.test(plain)) return null;
  const eq = spokenMath(text);
  if (eq.length) return { line: eq[0], kind: "equation" };
  if (/\bfactori[sz]e|\bsimplify|\bexpand/.test(plain)) {
    const ex = spokenMath(text, true);
    if (ex.length) return { line: ex[0], kind: "expression" };
  }
  return null;
}

/** The newest problem in the call, from what Kopallo or the learner said. Looks back `max` messages. */
export function findProblem(history: MessageParam[], max = 14): Problem | null {
  for (let i = history.length - 1, seen = 0; i >= 0 && seen < max; i--, seen++) {
    const m = history[i];
    const text = m.role === "user" ? withoutNotes(textOf(m)) : textOf(m);
    // A reply can read several things; the last problem in it is the one being asked.
    const sentences = text.split(/(?<=[.?!])\s+/).reverse();
    for (const s of sentences) {
      const p = problemIn(s);
      if (p) return p;
    }
  }
  return null;
}

const lettersOf = (line: string) => new Set(line.replace(/sqrt/g, "").match(/[a-z]/g) ?? []);
const sameLetters = (a: string, b: string) => {
  const x = lettersOf(a);
  const y = lettersOf(b);
  return x.size === y.size && [...x].every((l) => y.has(l));
};
const squash = (s: string) => s.replace(/\s+/g, "");

export interface StepCheck {
  problem: string;
  checked: { line: string; ok: boolean; why: string }[];
}

/**
 * Checks the steps in what the learner just said. Null when they said no
 * maths Kopallo can read, or there's no problem to check it against.
 */
export function checkSpokenSteps(said: string, history: MessageParam[]): StepCheck | null {
  if (!said.trim()) return null;
  // A problem stated in this very turn ("help me with 2x + 3 = 11, I got 2x = 7").
  let problem: Problem | null = null;
  let steps: string[] = [];
  const sentences = said.split(/(?<=[.?!])\s+|\b(?:so|then|and then|which gives|therefore|i got|i get)\b/i);
  for (const s of sentences) {
    if (!s || !s.trim()) continue;
    const p: Problem | null = problem ? null : problemIn(s);
    if (p) {
      problem = p;
      // Steps said after the problem in the same sentence ("solve 2x + 3 = 11 ... 2x = 7").
      steps.push(...spokenMath(s, p.kind === "expression").slice(1));
      continue;
    }
    steps.push(...spokenMath(s, true));
  }
  problem ??= findProblem(history);
  if (!problem) return null;
  const p = problem;
  // "The answer is 4" means the problem's letter is 4, when it has just one.
  const letters = [...lettersOf(p.line)];
  if (letters.length === 1 && p.kind === "equation") {
    const bare = said.match(/\b(?:the )?answers? (?:is|are|=)\s+[^.?!]*/gi) ?? [];
    for (const b of bare) {
      const fixed = b.replace(/^(?:the )?answers? (?:is|are|=)\s+/i, `${letters[0]} equals `);
      if (!/[a-z]\s*(?:=|equals)/i.test(b.replace(/^(?:the )?answers? (?:is|are|=)/i, ""))) steps.push(...spokenMath(fixed));
    }
  }
  steps = [...new Set(steps)].filter((st) => {
    if (squash(st) === squash(p.line)) return false;
    if (!sameLetters(st, p.line)) return false;
    // Equations against an equation; an expression only against an expression,
    // and only with brackets: "x plus 2 times x plus 3" is too unclear to mark.
    return p.kind === "equation" ? st.includes("=") : !st.includes("=") && st.includes("(");
  });
  if (!steps.length) return null;
  const checked: StepCheck["checked"] = [];
  for (const st of steps.slice(0, 6)) {
    let r;
    try {
      r = checkSteps([p.line, st]).steps[1];
    } catch {
      continue;
    }
    if (r.status === "ok") checked.push({ line: st, ok: true, why: "" });
    else if (r.status === "error") checked.push({ line: st, ok: false, why: r.message });
  }
  return checked.length ? { problem: p.line, checked } : null;
}

/** The note for the AI, for this request only. */
export function stepNote(check: StepCheck): string {
  const wrong = check.checked.filter((c) => !c.ok);
  const right = check.checked.filter((c) => c.ok);
  const head = `(Kopallo note, not said by the learner: Kopallo's maths checker compared what the learner just said with the problem "${check.problem}".`;
  if (wrong.length) {
    const first = wrong[0];
    const okPart = right.length ? ` These were right: ${right.map((c) => `"${c.line}"`).join(", ")}.` : "";
    return `${head} "${first.line}" is WRONG (${first.why}).${okPart} Don't call it right and don't praise it. Kindly say that step has a slip, ask them to check it, and give one small hint about where it went wrong. Never say the answer, and never read out the checker's numbers. Only if they were clearly giving you a new problem, ignore this note.)`;
  }
  return `${head} ${right.map((c) => `"${c.line}"`).join(", ")} ${right.length === 1 ? "is" : "are"} correct. You may say so and praise something specific, then help with the next step.)`;
}

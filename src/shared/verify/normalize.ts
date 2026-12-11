/**
 * Turns a line of handwritten-style maths (as read from a photo or typed by a
 * learner) into text that mathjs can parse.
 *
 * South African learners use a decimal comma ("2,5"), the × and ÷ signs,
 * superscript squares and the √ sign, so each of those is rewritten here.
 */

const DASHES = /[−‒–—―]/g; // − ‒ – — ―
const TIMES = /[×·⋅∙]/g; // × · ⋅ ∙
const DIVIDE = /[÷∕⁄]/g; // ÷ ∕ ⁄

const SUPERSCRIPTS: Record<string, string> = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
};

export function normalizeLine(raw: string): string {
  let s = raw.trim();

  // A chain of working often starts a line with "=" ("= 2x + 6").
  // The caller decides what that means; we only strip spacing here.
  s = s.replace(DASHES, "-").replace(TIMES, "*").replace(DIVIDE, "/");

  // Superscript powers: x² → x^2, x¹⁰ → x^10
  s = s.replace(/[⁰¹²³⁴-⁹]+/g, (m) => {
    const digits = [...m].map((c) => SUPERSCRIPTS[c] ?? "").join("");
    return `^${digits}`;
  });

  // Square roots: √(x+1) → sqrt(x+1), √16 → sqrt(16), √x → sqrt(x)
  s = s.replace(/√\s*\(/g, "sqrt(");
  s = s.replace(/√\s*(\d+(?:[.,]\d+)?|[A-Za-z])/g, "sqrt($1)");

  // Decimal comma between digits: 2,5 → 2.5 (but "f(2, 5)" keeps its space).
  s = s.replace(/(\d),(\d)/g, "$1.$2");

  // Common words and symbols learners write instead of operators.
  s = s.replace(/(\d)\s+x\s+(?=\d)/g, "$1 * "); // "3 x 4" meaning times
  s = s.replace(/:/g, "/");

  // School logs: "log" means base 10 and "ln" means natural log.
  s = s.replace(/\blog\s*\(/g, "log10(").replace(/\bln\s*\(/g, "log(");

  // A single letter before a bracket is multiplication, not a function:
  // x(x - 1) → x*(x - 1). Named functions (sin, sqrt, log10) have longer names.
  s = s.replace(/(^|[^A-Za-z0-9_])([A-Za-z])\s*\(/g, "$1$2*(");

  // Drop a trailing full stop and repeated spaces.
  s = s.replace(/\.\s*$/, "").replace(/\s+/g, " ");

  return s.trim();
}

/**
 * Splits "x = 2 or x = -3", "x = 2; x = -3" or "x = 2 and x = -3" into parts.
 * Returns null when the line is not a list of answers.
 */
export function splitAnswerList(line: string): string[] | null {
  const parts = line
    .split(/\s*(?:\bor\b|\band\b|;|\|)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts : null;
}

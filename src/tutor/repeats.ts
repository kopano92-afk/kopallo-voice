import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";

/**
 * Making "I had to repeat myself" visible in CloudWatch.
 *
 * Live test 6: the learner said "Next Tuesday." and "Derivatives." as
 * answers, and Kopallo asked for the topic again. Each turn now notes two
 * things, with no words logged:
 *  - learnerRepeated: the learner said much the same as one of their last
 *    few lines (they had to say it again);
 *  - reasked: Kopallo asked much the same question as one it already asked
 *    on this call.
 */

/** Words that carry no meaning for "is this the same thing again". */
const FILLER = new Set([
  "um", "uh", "erm", "eh", "ah", "oh", "okay", "ok", "so", "like", "the", "a", "an", "and", "is", "it", "its", "i", "i'm",
  "you", "your", "me", "my", "to", "of", "on", "in", "for", "please", "just", "well", "yeah", "hey", "kopallo", "can", "do",
  "what", "which", "that", "this", "are", "be", "with", "would", "will", "said", "say", "sorry", "great", "alright", "got", "now",
]);

/** A one-word line that is expected to come again and again ("yes", "no", "hello"). */
const EVERYDAY = new Set(["yes", "no", "yep", "nope", "yebo", "ja", "nee", "hi", "hello", "thanks", "sure", "right", "next", "again", "hmm"]);

export function contentWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z0-9'+\-*/^= ]+/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ""))
    .filter((w) => w && !FILLER.has(w));
}

/** Share of words two lines have in common (Jaccard), 0 to 1. */
export function overlap(a: string[], b: string[]): number {
  const A = new Set(a);
  const B = new Set(b);
  if (A.size === 0 || B.size === 0) return 0;
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return both / (A.size + B.size - both);
}

/**
 * How many of their lines ago the learner said much the same thing, or null.
 * `before` is their earlier lines, oldest first (the last few are enough).
 */
export function learnerRepeated(said: string, before: string[]): number | null {
  const now = contentWords(said);
  if (now.length === 0) return null;
  if (now.length === 1 && EVERYDAY.has(now[0])) return null;
  for (let i = before.length - 1, ago = 1; i >= 0 && ago <= 4; i--, ago++) {
    const then = contentWords(before[i]);
    if (then.length === 0) continue;
    const same = now.length <= 2 ? now.every((w) => then.includes(w)) && then.length <= 3 : overlap(now, then) >= 0.7;
    if (same) return ago;
  }
  return null;
}

/** The questions in a spoken reply: its sentences that end with a question mark. */
export function questionsIn(text: string): string[] {
  return (text.match(/[^.!?]*\?/g) ?? []).map((q) => q.trim()).filter(Boolean);
}

/** Check-in questions a tutor rightly asks again and again ("Ready?", "Does that make sense?"). */
const CHECK_IN = new Set(["does", "did", "want", "ready", "right", "sure", "understand", "sense", "make", "good", "next", "another", "try", "fine", "there", "still", "okay", "go", "one", "more", "how", "going", "feel"]);

/** A question worth counting: two meaning words, or one that isn't a check-in. */
const meaningful = (w: string[]) => w.length >= 2 ? w.some((x) => !CHECK_IN.has(x)) : w.length === 1 && w[0].length >= 4 && !CHECK_IN.has(w[0]);

/** True when the reply asks much the same question as one of Kopallo's earlier replies on this call. */
export function reasked(reply: string, earlierReplies: string[]): boolean {
  const asked = questionsIn(reply).map(contentWords).filter(meaningful);
  if (asked.length === 0) return false;
  const before = earlierReplies.flatMap(questionsIn).map(contentWords).filter(meaningful);
  return asked.some((q) => before.some((b) => overlap(q, b) >= 0.6));
}

/** Kopallo's earlier spoken replies on this call, oldest first (the last `max`). */
export function earlierReplies(history: MessageParam[], max = 6): string[] {
  const out: string[] = [];
  for (const m of history) {
    if (m.role !== "assistant") continue;
    const text = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
    if (text.trim()) out.push(text.trim());
  }
  return out.slice(-max);
}

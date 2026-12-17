/**
 * "I'm in... um" or "So the answer is": the learner paused mid-sentence and
 * ConversationRelay sent the words so far as a finished line.
 *
 * Live test 9 (Dec 2026): Kopallo started answering half a sentence, the
 * learner carried on, and the reply was cut off (logged as "superseded").
 * When a line ends on a word that can't end a sentence, Kopallo waits a
 * moment for the rest before answering. A full sentence is answered at once.
 */

/** How long to wait for the rest of a line that ends mid-sentence. */
export const UNFINISHED_WAIT_MS = 600;

// Words a sentence doesn't end on. "it", "that" and "one" can end one, so they aren't here.
const OPEN_ENDINGS = new Set([
  "and", "but", "so", "because", "cause", "cos", "or", "then", "if", "when", "with", "for", "to", "of", "in", "on", "at",
  "the", "a", "an", "my", "our", "your", "is", "are", "was", "um", "umm", "uh", "uhm", "er", "erm", "like", "i'm", "im",
  "i", "we're", "it's", "plus", "minus", "times", "over", "equals", "than",
  // "I gotta" ... "go.": a pause split the line (live test 10).
  "gotta", "gonna", "wanna", "need", "have", "must",
]);

export function looksUnfinished(text: string): boolean {
  const t = text.trim().replace(/[’`]/g, "'");
  if (!t || /[?!]$/.test(t)) return false;
  // A trailing comma or dots: the speech-to-text heard the sentence carry on.
  if (/(?:,|\.\.\.|…)$/.test(t)) return true;
  const words = t.toLowerCase().replace(/[.]+$/, "").split(/\s+/);
  const last = words[words.length - 1];
  return OPEN_ENDINGS.has(last);
}

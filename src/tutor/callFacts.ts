import type { Config } from "../config";
import type { CallState, CallStore } from "../store/types";
import { topicsIn } from "../features/planFlow";
import { readTestAsk, readTestDay, sayTestDay } from "../features/testDay";
import { lastAssistantText } from "./toolPick";
import { todayFor } from "../features/studyPack";

/**
 * What the learner has told Kopallo on this call, kept as a short running
 * summary: their first name, grade, topics and test day.
 *
 * Claude gets the whole call's history, but the backup AIs get only the last
 * few messages, and a long call can bury "my test is on Tuesday" twenty turns
 * back. So these facts are read from the learner's words in code and given
 * to the AI as a note on every turn ("use these, never ask again").
 *
 * Privacy: the facts are kept only for this call, in a record that expires
 * with it, and are never logged (the log line counts them, nothing more).
 * The tutor still never asks for a name; it uses one only if the learner
 * offered it.
 */

export interface CallFacts {
  name?: string;
  grade?: number;
  topics?: string[];
  /** YYYY-MM-DD. */
  testDay?: string;
}

export const factsKey = (connectionId: string) => `facts#${connectionId}`;

const MAX_TOPICS = 4;

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[.,!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const GRADE_WORDS: Record<string, number> = { eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

const GRADE = String.raw`(\d{1,2}|eight|nine|ten|eleven|twelve)`;
const ORDINAL_WORDS: Record<string, number> = { eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12 };

function gradeNumber(word: string): number | undefined {
  const n = /^\d+$/.test(word) ? Number(word) : (GRADE_WORDS[word] ?? ORDINAL_WORDS[word]);
  return n !== undefined && n >= 4 && n <= 12 ? n : undefined;
}

/**
 * "Grade 11", "I'm in grade ten", "I'm in matric", "12th grade", and a bare
 * "Grade 12." said on its own (live test 9: a pause split "I'm in... grade 12"
 * into two lines). The learner's grade, 4 to 12.
 */
export function gradeIn(text: string): number | undefined {
  const line = plain(text);
  if (/\b(?:i'?m|i am|we'?re|we are) (?:doing |in |a )?matric\b|\bmatric (?:learner|student|maths|this year)\b|^(?:in )?matric$/.test(line)) return 12;
  // "12th grade", "twelfth grade": always the learner's own way of saying it.
  const ord = /\b(?:(\d{1,2})(?:st|nd|rd|th)|(eighth|ninth|tenth|eleventh|twelfth)) grade\b/.exec(line);
  if (ord && /\b(?:i'?m|i am|in|my|doing)\b/.test(line)) return gradeNumber(ord[1] ?? ord[2]);
  // A line that is only the grade: "Grade 12.", "In grade 12", "Grade twelve, yeah."
  const bare = new RegExp(String.raw`^(?:(?:yes|yeah|um|uh|so|okay|ok) )*(?:i'?m )?(?:in |a )?(?:grade|gr) ${GRADE}(?:th)?(?: (?:yes|yeah|learner|student))?$`).exec(line);
  if (bare) return gradeNumber(bare[1]);
  const m = new RegExp(String.raw`\b(?:grade|gr) ${GRADE}(?:th)?\b`).exec(line);
  if (!m) return undefined;
  // Only the learner's own grade: "a grade 10 question" is about the work.
  const own =
    /\b(?:i'?m|i am|in|my|doing|we'?re)\s+(?:a\s+)?(?:grade|gr)\b/.test(line) ||
    new RegExp(String.raw`\b(?:grade|gr) ${GRADE}(?:th)? (?:learner|student|pupil|kid)\b`).test(line);
  return own ? gradeNumber(m[1]) : undefined;
}

const NOT_A_NAME = new Set([
  "kopallo", "fine", "good", "okay", "ok", "here", "back", "ready", "done", "stuck", "sure", "sorry", "not", "in", "grade",
  "doing", "writing", "busy", "tired", "confused", "lost", "the", "a", "maths", "math", "learner", "student",
]);

/** "My name is Lerato", "call me Thabo", "I'm called Sipho": a first name the learner offered. */
export function nameIn(text: string): string | undefined {
  const m = /\b(?:my name is|my name's|i'?m called|you can call me|just call me|call me)\s+([a-zA-Z][a-zA-Z'-]{1,20})\b/i.exec(text.replace(/[’`]/g, "'"));
  if (!m) return undefined;
  const word = m[1].toLowerCase();
  if (NOT_A_NAME.has(word) || /^(?:back|later|tomorrow|tonight|in|at|when|after|before|if)$/.test(word)) return undefined;
  return word.charAt(0).toUpperCase() + word.slice(1);
}

// Kopallo just asked which day the test is ("When's your test?"), so a bare "Tomorrow." answers it.
const ASKED_TEST_DAY = /\b(?:when(?:'s| is| are)?|which day|what day|what date)\b[^?]*\b(?:test|exam|paper)\b|\b(?:test|exam)\b[^?]*\b(?:when|which day|what day)\b/i;

/**
 * The facts in one thing the learner said, added to what was already known.
 * `lastReply` is what Kopallo said just before, so an answer like "Tomorrow."
 * to "When's your test?" counts as the test day.
 */
export function mergeFacts(known: CallFacts, said: string, today: string, lastReply = ""): CallFacts {
  const out: CallFacts = { ...known };
  const name = nameIn(said);
  if (name) out.name = name;
  const grade = gradeIn(said);
  if (grade !== undefined) out.grade = grade;
  const topics = topicsIn(said);
  if (topics.length) {
    const all = [...(known.topics ?? [])];
    for (const t of topics) if (!all.includes(t)) all.push(t);
    out.topics = all.slice(-MAX_TOPICS);
  }
  const test = readTestAsk(said, today);
  if (test?.date) out.testDay = test.date;
  else if (!test && ASKED_TEST_DAY.test(lastReply) && said.trim().split(/\s+/).length <= 8) {
    const day = readTestDay(said, today);
    if (day) out.testDay = day;
  }
  return out;
}

export function factCount(f: CallFacts): number {
  return (f.name ? 1 : 0) + (f.grade ? 1 : 0) + (f.topics?.length ? 1 : 0) + (f.testDay ? 1 : 0);
}

/** The note the AI gets each turn, or null when nothing is known yet. */
export function factsNote(f: CallFacts, today: string): string | null {
  const parts: string[] = [];
  if (f.name) parts.push(`their name is ${f.name} (use it now and then, not every reply)`);
  if (f.grade) parts.push(`grade ${f.grade}`);
  if (f.topics?.length) parts.push(`topics: ${f.topics.join(", ")}`);
  if (f.testDay && f.testDay > today) parts.push(`test ${sayTestDay(today, f.testDay).trim()} (${f.testDay})`);
  if (!parts.length) return null;
  return `(Kopallo note, not said by the learner: what the learner has told you on this call: ${parts.join("; ")}. Use these and never ask for them again.)`;
}

function toRecord(f: CallFacts): Record<string, string | number | string[]> {
  const r: Record<string, string | number | string[]> = {};
  if (f.name) r.name = f.name;
  if (f.grade) r.grade = f.grade;
  if (f.topics?.length) r.topics = f.topics;
  if (f.testDay) r.testDay = f.testDay;
  return r;
}

function fromRecord(r: Record<string, unknown> | null): CallFacts {
  if (!r) return {};
  const f: CallFacts = {};
  if (typeof r.name === "string") f.name = r.name;
  if (typeof r.grade === "number") f.grade = r.grade;
  if (Array.isArray(r.topics)) f.topics = r.topics.filter((t): t is string => typeof t === "string").slice(0, MAX_TOPICS);
  if (typeof r.testDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.testDay)) f.testDay = r.testDay;
  return f;
}

export type FactKeeper = (connectionId: string, state: CallState, said: string) => Promise<string | null>;

/** Reads this turn's words into the call's facts and returns the note for this turn. */
export function makeFactKeeper(deps: {
  cfg: Pick<Config, "timeZones" | "maxCallSeconds">;
  store: Pick<CallStore, "getRecord" | "putRecord">;
  now: () => number;
  log: (event: string, data?: Record<string, unknown>) => void;
}): FactKeeper {
  return async (connectionId, state, said) => {
    const nowMs = deps.now();
    const nowSec = Math.floor(nowMs / 1000);
    const zone = state.zone ?? deps.cfg.timeZones[deps.cfg.timeZones.length - 1].zone;
    const today = todayFor(nowMs, zone);
    const known = fromRecord(await deps.store.getRecord(factsKey(connectionId), nowSec));
    const next = said.trim() ? mergeFacts(known, said, today, lastAssistantText(state.history)) : known;
    if (factCount(next) !== factCount(known) || JSON.stringify(next) !== JSON.stringify(known)) {
      await deps.store.putRecord(factsKey(connectionId), toRecord(next), nowSec + deps.cfg.maxCallSeconds + 600);
      // Counts only: never the facts themselves.
      deps.log("call_facts", { connectionId, facts: factCount(next), name: Boolean(next.name), grade: Boolean(next.grade), topics: next.topics?.length ?? 0, testDay: Boolean(next.testDay) });
    }
    return factsNote(next, today);
  };
}

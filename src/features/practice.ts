import type { CallStore } from "../store/types";
import { dayKey, endOfDayPlus } from "../callerKey";
import { cleanNote } from "./memory";
import { checkedPractice, type PracticeItem } from "./studyPack";

/**
 * Practice questions on request: "give me 10 questions on solving for x".
 *
 * The tutor writes the questions and their answers; every answer is checked
 * with the exact maths checker first, and any question whose answer doesn't
 * check out is left off, so a learner is never marked against a wrong
 * answer. One or two questions are read aloud on the call. Three or more
 * are texted as a numbered list, after the learner says yes to the number
 * (read back as its last three digits). The answers stay with Kopallo: they
 * are texted or read only when the learner asks, and Kopallo uses them to
 * mark the learner's answers, on this call or on the check-back call.
 *
 * The set is kept for a day, under the learner's key (or the call's, on a
 * website call), so a check-back call can mark it. It holds maths only.
 */

export const MAX_SET = 10;
/** Up to this many are read aloud; more are texted. */
export const READ_ALOUD_MAX = 2;
const MAX_QUESTION_CHARS = 60;
const MAX_TOPIC_CHARS = 40;
export const SET_KEEP_SECONDS = 24 * 60 * 60;
/** Texts of questions or answers: per call, and per learner per day. */
export const MAX_PRACTICE_TEXTS_PER_CALL = 3;
export const MAX_PRACTICE_TEXTS_PER_DAY = 6;
/** A set made this long ago or less sizes a check-back on its own. */
export const FRESH_SET_MS = 30 * 60_000;

export const practiceKey = (owner: string) => `practice#${owner}`;

export interface PracticeSet {
  id: string;
  topic: string;
  items: PracticeItem[];
  /** When it was made, in ms. */
  at: number;
  /** Whether the questions have been texted to the learner. */
  texted: boolean;
}

/** Plain printable text only: it may go into an SMS. */
function plain(value: unknown, max: number): string | null {
  const t = cleanNote(value, max);
  return t && /^[\x20-\x7E]+$/.test(t) ? t : null;
}

/**
 * Reads the tool's topic and questions. Small models name the fields
 * differently, so q/question and a/answer are both taken.
 */
export function readSetInput(input: Record<string, unknown>): { topic: string; items: PracticeItem[] } | string {
  const topic = plain(input.topic, MAX_TOPIC_CHARS);
  if (!topic) return `give topic as a few plain words under ${MAX_TOPIC_CHARS} characters, like "solving for x"`;
  const raw = input.questions;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SET) return `give questions as 1 to ${MAX_SET} items, each {"q": question, "a": answer}`;
  const items: PracticeItem[] = [];
  for (const p of raw) {
    const r = p && typeof p === "object" ? (p as Record<string, unknown>) : {};
    const q = plain(r.q ?? r.question, MAX_QUESTION_CHARS);
    const a = plain(r.a ?? r.answer, MAX_QUESTION_CHARS);
    if (!q || !a) {
      return `each question needs q and a as plain maths under ${MAX_QUESTION_CHARS} characters, like {"q":"Solve 2x + 5 = 17","a":"x = 6"}`;
    }
    items.push({ question: q, answer: a });
  }
  return { topic, items };
}

/** Questions whose answers the maths checker confirms, and how many were left off. */
export function checkSet(items: PracticeItem[]): { kept: PracticeItem[]; dropped: number } {
  return checkedPractice(items);
}

const SEP = "\t";

export async function saveSet(store: CallStore, owner: string, set: PracticeSet): Promise<void> {
  await store.putRecord(
    practiceKey(owner),
    { id: set.id, topic: set.topic, items: set.items.map((i) => `${i.question}${SEP}${i.answer}`), at: set.at, texted: set.texted ? 1 : 0 },
    Math.floor(set.at / 1000) + SET_KEEP_SECONDS,
  );
}

export async function readSet(store: CallStore, owner: string, nowMs: number): Promise<PracticeSet | null> {
  const rec = await store.getRecord(practiceKey(owner), Math.floor(nowMs / 1000));
  if (!rec || typeof rec.id !== "string" || typeof rec.topic !== "string" || !Array.isArray(rec.items) || typeof rec.at !== "number") return null;
  const items: PracticeItem[] = [];
  for (const s of rec.items) {
    const bar = typeof s === "string" ? s.indexOf(SEP) : -1;
    if (bar > 0) items.push({ question: s.slice(0, bar), answer: s.slice(bar + 1) });
  }
  if (items.length === 0) return null;
  return { id: rec.id, topic: rec.topic, items, at: rec.at, texted: rec.texted === 1 };
}

/** How long to give the learner for `count` questions: a minute and a half each, from 2 to 15 minutes. */
export function minutesFor(count: number): number {
  return Math.min(15, Math.max(2, Math.ceil(count * 1.5)));
}

/** The questions as a text: a numbered list, without the answers. */
export function questionsText(set: PracticeSet): string {
  const lines = set.items.map((i, n) => `${n + 1}) ${i.question}`);
  return [`Kopallo practice: ${set.topic}`, ...lines, "Work them out on paper. Kopallo will ask for your answers."].join("\n");
}

/** The answers as a text, numbered like the questions. */
export function answersText(set: PracticeSet): string {
  return [`Kopallo answers: ${set.topic}`, ...set.items.map((i, n) => `${n + 1}) ${i.answer}`)].join("\n");
}

/** The questions as the tutor reads them, numbered. */
export function questionList(set: PracticeSet): string {
  return set.items.map((i, n) => `${n + 1}) ${i.question}`).join(" ");
}

/** Question and answer pairs, for marking. */
export function markingList(set: PracticeSet): string {
  return set.items.map((i, n) => `${n + 1}) ${i.question} -> ${i.answer}`).join("; ");
}

/** The last three digits of the learner's number, for them to confirm it. */
export function lastDigits(learner: string): string {
  const digits = learner.replace(/\D/g, "");
  return digits.slice(-3);
}

/** Counts one practice text against the call's and the day's limits. False when either is reached. */
export async function countPracticeText(store: CallStore, connectionId: string, owner: string, nowMs: number): Promise<boolean> {
  const nowSec = Math.floor(nowMs / 1000);
  if (!(await store.countWithin(`practicetexts#${connectionId}`, MAX_PRACTICE_TEXTS_PER_CALL, nowSec + 3 * 3600))) return false;
  return store.countWithin(`practicetexts#${owner}#${dayKey(nowMs)}`, MAX_PRACTICE_TEXTS_PER_DAY, endOfDayPlus(nowMs));
}

/** Whether a send error means the learner replied STOP to our number. */
export function optedOut(err: unknown): boolean {
  const message = err instanceof Error ? err.message : "";
  const code = (err as { code?: unknown } | null)?.code;
  return code === 21610 || /21610|replied with STOP|unsubscribed/i.test(message);
}

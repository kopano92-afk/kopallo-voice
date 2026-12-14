import type { Config } from "../config";
import type { CallStore, RecordData } from "../store/types";
import { dateIn, daysBetween, sayDay } from "./localTime";

/**
 * What Kopallo keeps about a learner between calls, only after the learner
 * says yes: a study log (what each call covered and how it went) and up to
 * three mistakes to practise. Keyed by the hashed phone number, never the
 * number, and deleted on their own after MEMORY_DAYS without a call that
 * adds to them, or at once on "forget me".
 */
export const MAX_NOTES = 3;
export const MAX_LOG = 12;
export const MAX_NOTE_LENGTH = 160;
export const MAX_LOG_PART = 80;

const memoryKey = (callerKey: string) => `memory#${callerKey}`;

/** One line of the study log. */
export interface LogEntry {
  /** The learner's calendar day, YYYY-MM-DD. */
  day: string;
  topic: string;
  result: string;
}

export interface Memory {
  /** The learner's day they first said yes, YYYY-MM-DD. */
  since: string;
  notes: string[];
  log: LogEntry[];
}

/**
 * Text Kopallo may save or text: short, with no web or email address and no
 * long run of digits (which could be a phone or ID number). Null otherwise.
 */
export function cleanNote(value: unknown, max = MAX_NOTE_LENGTH): string | null {
  if (typeof value !== "string") return null;
  const t = value.replace(/\s+/g, " ").trim();
  if (!t || t.length > max) return null;
  if (/@|https?:|www\.|\.(com|net|org|co\.za)\b/i.test(t)) return null;
  if (/[0-9]{7,}/.test(t.replace(/[\s().-]/g, ""))) return null;
  return t;
}

/**
 * Like cleanNote, but a note that is a little long is cut at a word (up to
 * twice `max`), so a save after the learner said yes doesn't fail on length.
 * The same checks for addresses and long numbers apply.
 */
export function fitNote(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  let t = value.replace(/\s+/g, " ").trim();
  if (!t || t.length > max * 2) return null;
  if (t.length > max) {
    const cut = t.lastIndexOf(" ", max - 3);
    t = `${t.slice(0, cut > max / 2 ? cut : max - 3).replace(/[\s,;:.-]+$/, "")}...`;
  }
  return cleanNote(t, max);
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : [];
}

function parseEntry(raw: string): LogEntry | null {
  const [day, topic, result] = raw.split("|");
  return /^\d{4}-\d{2}-\d{2}$/.test(day ?? "") && topic && result ? { day, topic, result } : null;
}

function toRecord(m: Memory): RecordData {
  return { since: m.since, notes: m.notes, log: m.log.map((e) => `${e.day}|${e.topic}|${e.result}`) };
}

/** The learner's memory, or null if they never said yes (or it was deleted or ran out). */
export async function getMemory(store: CallStore, callerKey: string, nowMs: number): Promise<Memory | null> {
  const rec = await store.getRecord(memoryKey(callerKey), Math.floor(nowMs / 1000));
  if (!rec) return null;
  return {
    since: typeof rec.since === "string" ? rec.since : "",
    notes: strings(rec.notes).slice(-MAX_NOTES),
    log: strings(rec.log)
      .map(parseEntry)
      .filter((e): e is LogEntry => e !== null)
      .slice(-MAX_LOG),
  };
}

export async function getNotes(store: CallStore, callerKey: string, nowMs: number): Promise<string[]> {
  return (await getMemory(store, callerKey, nowMs))?.notes ?? [];
}

async function save(cfg: Config, store: CallStore, callerKey: string, m: Memory, nowMs: number): Promise<void> {
  await store.putRecord(memoryKey(callerKey), toRecord(m), Math.floor(nowMs / 1000) + cfg.memoryDays * 86_400);
}

async function current(store: CallStore, callerKey: string, nowMs: number, zone: string): Promise<Memory> {
  return (await getMemory(store, callerKey, nowMs)) ?? { since: dateIn(nowMs, zone), notes: [], log: [] };
}

/** Adds a mistake to practise (the newest three are kept) and restarts the keep period. */
export async function addNote(cfg: Config, store: CallStore, callerKey: string, note: string, nowMs: number, zone: string): Promise<number> {
  const m = await current(store, callerKey, nowMs, zone);
  m.notes = [...m.notes.filter((n) => n !== note), note].slice(-MAX_NOTES);
  await save(cfg, store, callerKey, m, nowMs);
  return m.notes.length;
}

/** Adds a line to the study log (the newest twelve are kept) and restarts the keep period. */
export async function addLogEntry(
  cfg: Config,
  store: CallStore,
  callerKey: string,
  topic: string,
  result: string,
  nowMs: number,
  zone: string,
): Promise<number> {
  const m = await current(store, callerKey, nowMs, zone);
  const entry = { day: dateIn(nowMs, zone), topic: topic.replace(/\|/g, "/"), result: result.replace(/\|/g, "/") };
  // The same topic twice on one day keeps only the newer result.
  m.log = [...m.log.filter((e) => !(e.day === entry.day && e.topic === entry.topic)), entry].slice(-MAX_LOG);
  await save(cfg, store, callerKey, m, nowMs);
  return m.log.length;
}

/** "today", "yesterday", "on Thursday (6 days ago)", "on Monday 4 January (16 days ago)". */
export function whenWords(day: string, nowMs: number, zone: string): string {
  const ago = daysBetween(day, dateIn(nowMs, zone));
  if (ago <= 0) return "today";
  if (ago === 1) return "yesterday";
  const [weekday, date] = sayDay(day);
  if (ago < 7) return `on ${weekday} (${ago} days ago)`;
  return `on ${weekday} ${date} (${ago} days ago)`;
}

/** The study log as words the tutor can read back, newest first. */
export function logWords(m: Memory, nowMs: number, zone: string, max = MAX_LOG): string {
  if (m.log.length === 0) return "The study log is empty so far.";
  return [...m.log]
    .reverse()
    .slice(0, max)
    .map((e, i) => `${i + 1}. ${whenWords(e.day, nowMs, zone)}: ${e.topic}, ${e.result}.`)
    .join(" ");
}

export async function forgetNotes(store: CallStore, callerKey: string): Promise<void> {
  await store.deleteRecord(memoryKey(callerKey));
}

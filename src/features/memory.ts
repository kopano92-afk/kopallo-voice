import type { Config } from "../config";
import type { CallStore } from "../store/types";

/**
 * Notes about a learner's mistakes, kept between calls only after the
 * learner says yes. Keyed by the hashed phone number, never the number,
 * and deleted on their own after MEMORY_DAYS or at once on "forget me".
 */
export const MAX_NOTES = 3;
export const MAX_NOTE_LENGTH = 160;

const memoryKey = (callerKey: string) => `memory#${callerKey}`;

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

export async function getNotes(store: CallStore, callerKey: string, nowMs: number): Promise<string[]> {
  const rec = await store.getRecord(memoryKey(callerKey), Math.floor(nowMs / 1000));
  return Array.isArray(rec?.notes) ? rec.notes.filter((n): n is string => typeof n === "string").slice(-MAX_NOTES) : [];
}

/** Adds a note (the newest three are kept) and restarts the keep period. */
export async function addNote(cfg: Config, store: CallStore, callerKey: string, note: string, nowMs: number): Promise<number> {
  const notes = [...(await getNotes(store, callerKey, nowMs)).filter((n) => n !== note), note].slice(-MAX_NOTES);
  await store.putRecord(memoryKey(callerKey), { notes }, Math.floor(nowMs / 1000) + cfg.memoryDays * 86_400);
  return notes.length;
}

export async function forgetNotes(store: CallStore, callerKey: string): Promise<void> {
  await store.deleteRecord(memoryKey(callerKey));
}

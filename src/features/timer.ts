import type { Job } from "../context";
import type { CallStore } from "../store/types";

/**
 * The thinking timer: "give me two minutes to try it", "hold on, let me
 * write this down". Kopallo says it will be quiet, sends no "are you still
 * there?" check-ins and doesn't hang up while the timer runs, and when time
 * is up the tutor asks how they got on. If the learner speaks up before then
 * ("I got x equals 3"), the timer is dropped and the conversation carries on.
 *
 * ConversationRelay sends nothing while a caller is silent, so the timer is
 * a background run of this Lambda (like the quiet check), chained in steps
 * of at most 90 seconds so each run ends well inside the 2-minute timeout.
 * The timer is kept only for the length of the call. The background run is
 * in src/jobs/timer.ts.
 */

export type TimerJob = Extract<Job, { kind: "timer" }>;

export const timerKey = (connectionId: string) => `timer#${connectionId}`;

/** Shortest and longest timer, in seconds. */
export const MIN_TIMER_SECONDS = 20;
export const MAX_TIMER_SECONDS = 600;
/** Words in the first seconds after the timer starts ("okay, thanks") don't cancel it. */
export const TIMER_GRACE_MS = 10_000;

export interface Timer {
  id: string;
  /** When it was set and when it ends, in ms. */
  startedAt: number;
  until: number;
  seconds: number;
}

export async function readTimer(store: CallStore, connectionId: string, nowMs: number): Promise<Timer | null> {
  const rec = await store.getRecord(timerKey(connectionId), Math.floor(nowMs / 1000));
  if (!rec || typeof rec.id !== "string" || typeof rec.until !== "number" || typeof rec.startedAt !== "number") return null;
  return { id: rec.id, startedAt: rec.startedAt, until: rec.until, seconds: typeof rec.seconds === "number" ? rec.seconds : 0 };
}

/** Whether a timer is running now, so the quiet check stays silent. */
export async function timerRunning(store: CallStore, connectionId: string, nowMs: number): Promise<boolean> {
  const t = await readTimer(store, connectionId, nowMs);
  return t !== null && t.until > nowMs;
}

/** The timer's length as Kopallo says it: "2 minutes", "45 seconds", "1 and a half minutes". */
export function sayLength(seconds: number): string {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  const whole = minutes === 1 ? "1 minute" : `${minutes} minutes`;
  if (rest === 0) return whole;
  if (rest === 30) return minutes === 1 ? "1 and a half minutes" : `${minutes} and a half minutes`;
  return `${whole} ${rest} seconds`;
}

/** Reads the tool's seconds: a whole number from 20 to 600, or null. */
export function readSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const s = Math.round(value);
  return s < MIN_TIMER_SECONDS || s > MAX_TIMER_SECONDS ? null : s;
}

export interface TimerDeps {
  store: CallStore;
  now(): number;
  newId(): string;
  log(event: string, detail?: Record<string, unknown>): void;
  startJob?(job: Job): Promise<void>;
  maxCallSeconds: number;
}

export type SetTimerResult = { ok: true; seconds: number } | { ok: false; reason: "bad-length" | "unavailable" | "failed" };

/** Sets (or replaces) the call's timer and starts the background run that ends it. */
export async function setTimer(deps: TimerDeps, connectionId: string, secondsInput: unknown): Promise<SetTimerResult> {
  if (!deps.startJob) return { ok: false, reason: "unavailable" };
  const seconds = readSeconds(secondsInput);
  if (seconds === null) return { ok: false, reason: "bad-length" };
  const now = deps.now();
  const timer: Timer = { id: deps.newId(), startedAt: now, until: now + seconds * 1000, seconds };
  await deps.store.putRecord(timerKey(connectionId), { ...timer }, Math.floor(now / 1000) + deps.maxCallSeconds + 600);
  try {
    await deps.startJob({ kind: "timer", connectionId, id: timer.id });
  } catch (err) {
    await deps.store.takeRecord(timerKey(connectionId), Math.floor(now / 1000));
    deps.log("timer_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" });
    return { ok: false, reason: "failed" };
  }
  deps.log("timer_set", { connectionId, seconds });
  return { ok: true, seconds };
}

/** Called when the learner speaks: after the first few seconds, their words end the timer. */
export async function learnerSpokeDuringTimer(store: CallStore, connectionId: string, nowMs: number, log: TimerDeps["log"]): Promise<void> {
  const t = await readTimer(store, connectionId, nowMs);
  if (!t || nowMs - t.startedAt < TIMER_GRACE_MS) return;
  await store.takeRecord(timerKey(connectionId), Math.floor(nowMs / 1000));
  log("timer_cancelled", { connectionId, early: t.until > nowMs });
}

export function timeUpNote(seconds: number): string {
  return `(Kopallo note, not said by the learner: the ${sayLength(seconds)} the learner asked for are up. In one short, friendly sentence, say time's up and ask how they got on or what they've got so far.)`;
}

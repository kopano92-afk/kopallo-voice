import type { Config } from "../config";
import type { Job } from "../context";
import { dayKey, endOfDayPlus } from "../callerKey";
import { seal, unseal } from "../crypto/seal";
import type { CallStore } from "../store/types";
import { hourIn } from "./localTime";
import { callbacksOn, reachable, timeZoneFor } from "./reach";

/** What Kopallo needs from outside AWS Lambda and DynamoDB: the scheduler, Twilio and email. */
export interface Ports {
  /** Starts `job` once, at `at`, through EventBridge Scheduler. */
  createSchedule(name: string, at: Date, job: Job): Promise<void>;
  /** Deletes a schedule; a schedule that is already gone is fine. */
  deleteSchedule(name: string): Promise<void>;
  /** Rings `to` from our number `from`. Returns Twilio's call SID. */
  placeCall(to: string, from: string): Promise<string>;
  sendSms(to: string, from: string, body: string): Promise<void>;
  /** Ends a call that is still in progress (Status=completed). Returns Twilio's new call status. */
  endCall(callSid: string): Promise<string>;
  /** Sends a plain-text email through Amazon SES. */
  sendEmail(to: string, from: string, subject: string, body: string): Promise<void>;
}

export interface CallbackDeps {
  cfg: Config;
  store: CallStore;
  ports: Ports;
  now(): number;
  newId(): string;
  log(event: string, detail?: Record<string, unknown>): void;
  /** Sends one WebSocket frame on a live call (for switching language). Resolves false when the call has gone. */
  send?(connectionId: string, data: string): Promise<boolean>;
  /** Starts a background run of this Lambda (for the thinking timer). */
  startJob?(job: Job): Promise<void>;
}

/**
 * "missed": rung back a few minutes after a missed call. "booked": a day and
 * time the learner chose. "check": Kopallo hung up to give them time to work
 * and rings back in a few minutes to mark their answers.
 */
export type CallbackKind = "missed" | "booked" | "check";

export type BookFailure = "off" | "unreachable" | "bad-time" | "too-soon" | "outside-hours" | "too-far" | "limit" | "failed";
export type BookResult = { ok: true; dueAt: number; zone: string; existing: boolean } | { ok: false; reason: BookFailure };

/** A call wanted within this long counts as "now", so the hours don't apply: the learner is clearly awake. */
export const SOON_MS = 15 * 60_000;
const MIN_LEAD_MS = 60_000;
const KEEP_AFTER_DUE_SECONDS = 24 * 60 * 60;

const sec = (ms: number) => Math.floor(ms / 1000);
const recordKey = (id: string) => `callback#${id}`;
const nextKey = (kind: CallbackKind, callerKey: string) => `cbnext#${kind}#${callerKey}`;
export const scheduleName = (id: string) => `kopallo-cb-${id}`;

/** Why `dueAt` can't be booked, or null when it can. */
export function timeProblem(cfg: Config, dueAt: number, now: number, zone: string): BookFailure | null {
  if (!Number.isFinite(dueAt)) return "bad-time";
  if (dueAt < now + MIN_LEAD_MS - 1000) return "too-soon";
  if (dueAt <= now + SOON_MS) return null;
  if (dueAt > now + cfg.callbackMaxDaysAhead * 86_400_000) return "too-far";
  const { hour, minute } = hourIn(dueAt, zone);
  const tooEarly = hour < cfg.callbackFirstHour;
  const tooLate = hour > cfg.callbackLastHour || (hour === cfg.callbackLastHour && minute > 0);
  return tooEarly || tooLate ? "outside-hours" : null;
}

/**
 * Books a callback. A learner has at most one of each kind: a new booking
 * replaces the old one, and a second missed call while one is waiting
 * changes nothing. The number is kept sealed, and only until the call.
 */
export async function bookCallback(
  deps: CallbackDeps,
  req: { callerKey: string; learner: string; line: string; dueAt: number; kind: CallbackKind },
): Promise<BookResult> {
  const { cfg, store } = deps;
  if (!callbacksOn(cfg)) return { ok: false, reason: "off" };
  if (!reachable(req.learner, cfg.callbackCountries) || !cfg.callbackLines.includes(req.line)) {
    return { ok: false, reason: "unreachable" };
  }
  const now = deps.now();
  const zone = timeZoneFor(cfg, req.learner);
  const problem = timeProblem(cfg, req.dueAt, now, zone);
  if (problem) return { ok: false, reason: problem };

  if (req.kind === "missed") {
    const waiting = await store.getRecord(nextKey("missed", req.callerKey), sec(now));
    if (waiting && typeof waiting.dueAt === "number" && waiting.dueAt > now) {
      return { ok: true, dueAt: waiting.dueAt, zone, existing: true };
    }
  }

  const day = dayKey(now);
  const expires = endOfDayPlus(now);
  // Check-backs are short and come in a row during practice, so they have their own daily count.
  const perCaller =
    req.kind === "check"
      ? store.countWithin(`checkbacks#${req.callerKey}#${day}`, cfg.maxCheckBacksPerCallerPerDay, expires)
      : store.countWithin(`callbacks#${req.callerKey}#${day}`, cfg.maxCallbacksPerCallerPerDay, expires);
  if (!(await perCaller)) {
    return { ok: false, reason: "limit" };
  }
  if (!(await store.countWithin(`callbacks#${day}`, cfg.maxCallbacksPerDay, expires))) {
    deps.log("callback_daily_total_reached");
    return { ok: false, reason: "limit" };
  }

  await cancelCallback(deps, req.callerKey, req.kind);

  const id = deps.newId();
  const keepUntil = sec(req.dueAt) + KEEP_AFTER_DUE_SECONDS;
  await store.putRecord(
    recordKey(id),
    { learner: seal(cfg.callerHashSecret, req.learner), line: req.line, kind: req.kind, callerKey: req.callerKey, dueAt: req.dueAt },
    keepUntil,
  );
  await store.putRecord(nextKey(req.kind, req.callerKey), { id, dueAt: req.dueAt }, keepUntil);
  try {
    await deps.ports.createSchedule(scheduleName(id), new Date(req.dueAt), { kind: "callback", id });
  } catch (err) {
    await store.deleteRecord(recordKey(id));
    await store.deleteRecord(nextKey(req.kind, req.callerKey));
    deps.log("callback_schedule_failed", { error: err instanceof Error ? err.name : "unknown" });
    return { ok: false, reason: "failed" };
  }
  deps.log("callback_booked", { kind: req.kind, inSeconds: sec(req.dueAt - now) });
  return { ok: true, dueAt: req.dueAt, zone, existing: false };
}

/** What the learner wanted to pick up on a booked study-buddy call (a short maths note). */
export const topicKey = (callerKey: string) => `cbtopic#${callerKey}`;

/** A stored study-buddy topic, if it belongs to a call due about now (within 30 minutes). */
export function plannedTopic(data: Record<string, unknown> | null, now: number): string | null {
  if (!data || typeof data.topic !== "string" || typeof data.dueAt !== "number") return null;
  return Math.abs(now - data.dueAt) <= 30 * 60_000 ? data.topic : null;
}

/** What a booked callback is for: carrying on with a topic, or a quiz on mistakes. Null with no topic. */
export function plannedKind(data: Record<string, unknown> | null, now: number): "carry-on" | "quiz" | null {
  if (plannedTopic(data, now) === null) return null;
  return data?.quiz === 1 ? "quiz" : "carry-on";
}

/** The greeting's `planned` value for callbackWelcome. */
export function greetingPlan(data: Record<string, unknown> | null, now: number): boolean | "quiz" {
  const kind = plannedKind(data, now);
  return kind === "quiz" ? "quiz" : kind !== null;
}

/** What a check-back is for: the practice set or the problem they were working on. */
export const checkKey = (callerKey: string) => `cbcheck#${callerKey}`;

/** A stored check-back, if it belongs to a call due about now (from 2 minutes before to 15 after). */
export function plannedCheck(data: Record<string, unknown> | null, now: number): { about: string | null; setId: string | null } | null {
  if (!data || typeof data.dueAt !== "number") return null;
  if (now < data.dueAt - 2 * 60_000 || now > data.dueAt + 15 * 60_000) return null;
  return { about: typeof data.about === "string" ? data.about : null, setId: typeof data.setId === "string" ? data.setId : null };
}

/** The greeting's `planned` value for a callback: a check-back comes first, then a booked topic. */
export async function callbackPlan(store: CallStore, callerKey: string, now: number): Promise<boolean | "quiz" | "check"> {
  const nowSec = Math.floor(now / 1000);
  if (plannedCheck(await store.getRecord(checkKey(callerKey), nowSec), now)) return "check";
  return greetingPlan(await store.getRecord(topicKey(callerKey), nowSec), now);
}

/** Cancels the learner's waiting callback of this kind. False when there was none. */
export async function cancelCallback(deps: CallbackDeps, callerKey: string, kind: CallbackKind): Promise<boolean> {
  // A booked call's study-buddy topic goes with it (also when the learner texts CANCEL or STOP).
  if (kind === "booked") await deps.store.deleteRecord(topicKey(callerKey));
  if (kind === "check") await deps.store.deleteRecord(checkKey(callerKey));
  const next = await deps.store.takeRecord(nextKey(kind, callerKey), sec(deps.now()));
  if (!next || typeof next.id !== "string") return false;
  await deps.store.deleteRecord(recordKey(next.id));
  try {
    await deps.ports.deleteSchedule(scheduleName(next.id));
  } catch (err) {
    // The record is gone, so the scheduled run would find nothing to do.
    deps.log("callback_unschedule_failed", { error: err instanceof Error ? err.name : "unknown" });
  }
  return true;
}

/** When the learner's booked callback is due, or null. */
export async function bookedAt(deps: Pick<CallbackDeps, "store" | "now">, callerKey: string): Promise<number | null> {
  const next = await deps.store.getRecord(nextKey("booked", callerKey), sec(deps.now()));
  return next && typeof next.dueAt === "number" && next.dueAt > deps.now() ? next.dueAt : null;
}

/**
 * Runs when EventBridge Scheduler fires: takes the booking (so it can only
 * ever ring once) and rings the learner from the line they used.
 */
export async function runCallback(deps: CallbackDeps, id: string): Promise<"called" | "gone" | "busy" | "unreachable" | "failed"> {
  const { cfg, store } = deps;
  const rec = await store.takeRecord(recordKey(id), sec(deps.now()));
  if (!rec) {
    deps.log("callback_gone", { id });
    return "gone";
  }
  const kind: CallbackKind = rec.kind === "booked" ? "booked" : rec.kind === "check" ? "check" : "missed";
  if (typeof rec.callerKey === "string") {
    const next = await store.getRecord(nextKey(kind, rec.callerKey), sec(deps.now()));
    if (next?.id === id) await store.deleteRecord(nextKey(kind, rec.callerKey));
  }
  const learner = typeof rec.learner === "string" ? unseal(cfg.callerHashSecret, rec.learner) : null;
  const line = typeof rec.line === "string" ? rec.line : "";
  if (!callbacksOn(cfg) || !learner || !reachable(learner, cfg.callbackCountries) || !cfg.callbackLines.includes(line)) {
    deps.log("callback_unreachable", { id });
    return "unreachable";
  }
  // A check-back to a learner who is on a call with Kopallo right now (they kept talking) isn't needed.
  if (kind === "check" && typeof rec.callerKey === "string" && (await store.findConnectionForCaller(rec.callerKey))) {
    deps.log("callback_busy", { id, kind });
    return "busy";
  }
  try {
    const callSid = await deps.ports.placeCall(learner, line);
    deps.log("callback_placed", { id, kind, callSid });
    return "called";
  } catch (err) {
    deps.log("callback_failed", { id, error: err instanceof Error ? err.message.slice(0, 160) : "unknown" });
    return "failed";
  }
}

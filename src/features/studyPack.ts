import type { CallStore } from "../store/types";
import type { Config } from "../config";
import { checkSteps } from "../shared/verify/engine";
import { seal, unseal } from "../crypto/seal";
import { cleanNote } from "./memory";
import { dateIn, daysBetween, localToMs, sayDay } from "./localTime";
import { reachable } from "./reach";
import { scheduleName, type CallbackDeps } from "./callbacks";

/**
 * The study pack: real work Kopallo does for the learner during the call,
 * texted when the call ends, only after their clear yes.
 *
 * - A day-by-day plan up to their test, built from the topics they worked on
 *   (no AI involved in the dates, so a day is never made up).
 * - A practice sheet: questions like the ones they got wrong, with answers.
 *   Each question and answer is checked with the exact maths checker first,
 *   and any pair that doesn't check out is left off, so the sheet never
 *   carries a wrong answer.
 * - A reminder text the evening before the test (18:00 their time), sent by
 *   EventBridge Scheduler. Texting STOP or CANCEL cancels it.
 */

export const MAX_TOPICS = 4;
export const MAX_PRACTICE = 4;
const MAX_TOPIC_CHARS = 40;
const MAX_PRACTICE_CHARS = 60;
/** A plan never runs longer than this many days, however far away the test is. */
export const MAX_PLAN_DAYS = 6;
/** How far ahead a test date may be (and so a reminder). */
export const MAX_TEST_DAYS_AHEAD = 30;
const REMINDER_TIME = "18:00";
const MIN_REMINDER_LEAD_MS = 10 * 60_000;

const reminderKey = (id: string) => `reminder#${id}`;
const nextReminderKey = (callerKey: string) => `remnext#${callerKey}`;
/** Reminder schedules share the callbacks' name prefix, so the same scheduler permission covers them. */
export const REMINDER_ID_PREFIX = "rm-";

export interface PracticeItem {
  question: string;
  answer: string;
}

export interface PackInput {
  testDate: string | null;
  topics: string[];
  practice: PracticeItem[];
  reminder: boolean;
}

/** Plain printable text only: it goes into an SMS. */
function plain(value: unknown, max: number): string | null {
  const t = cleanNote(value, max);
  return t && /^[\x20-\x7E]+$/.test(t) ? t : null;
}

/** Reads the study-pack fields of the recap tool. Null fields when absent; an error string when malformed. */
export function readPackInput(input: Record<string, unknown>, today: string): PackInput | string {
  const rawDate = input.test_date;
  let testDate: string | null = null;
  if (rawDate !== undefined && rawDate !== "") {
    if (typeof rawDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(rawDate) || localToMs(rawDate, "12:00", "UTC") === null) {
      return "give test_date as YYYY-MM-DD, or leave it out";
    }
    const ahead = daysBetween(today, rawDate);
    if (ahead < 1 || ahead > MAX_TEST_DAYS_AHEAD) return `test_date must be between tomorrow and ${MAX_TEST_DAYS_AHEAD} days from today (${today})`;
    testDate = rawDate;
  }

  const topics: string[] = [];
  if (input.topics !== undefined) {
    if (!Array.isArray(input.topics) || input.topics.length > MAX_TOPICS) return `give topics as up to ${MAX_TOPICS} short maths topics`;
    for (const t of input.topics) {
      const clean = plain(t, MAX_TOPIC_CHARS);
      if (!clean) return `each topic must be plain words under ${MAX_TOPIC_CHARS} characters, like "factorising trinomials"`;
      topics.push(clean);
    }
  }

  const practice: PracticeItem[] = [];
  if (input.practice !== undefined) {
    if (!Array.isArray(input.practice) || input.practice.length > MAX_PRACTICE) return `give practice as up to ${MAX_PRACTICE} items`;
    for (const p of input.practice) {
      const q = p && typeof p === "object" ? plain((p as Record<string, unknown>).question, MAX_PRACTICE_CHARS) : null;
      const a = p && typeof p === "object" ? plain((p as Record<string, unknown>).answer, MAX_PRACTICE_CHARS) : null;
      if (!q || !a) return `each practice item needs question and answer as plain maths under ${MAX_PRACTICE_CHARS} characters`;
      practice.push({ question: q, answer: a });
    }
  }

  return { testDate, topics, practice, reminder: input.reminder === true };
}

/**
 * The maths part of a practice question, for the checker: "Factorise x^2+7x+12"
 * gives "x^2+7x+12", "Solve 2x + 5 = 17" gives "2x + 5 = 17".
 */
export function mathsOf(question: string): string {
  return question
    .replace(/^\s*(factori[sz]e|simplify|solve( for [a-z])?|expand|work out|calculate|find|evaluate)\s*:?\s*/i, "")
    .trim();
}

/** Keeps only the practice items whose answer the maths checker confirms. */
export function checkedPractice(items: PracticeItem[]): { kept: PracticeItem[]; dropped: number } {
  const kept: PracticeItem[] = [];
  for (const item of items) {
    const maths = mathsOf(item.question);
    let ok = false;
    try {
      ok = maths.length > 0 && checkSteps([maths, item.answer]).allVerified;
    } catch {
      ok = false;
    }
    if (ok) kept.push(item);
  }
  return { kept, dropped: items.length - kept.length };
}

function shortDay(day: string): string {
  const [weekday, date] = sayDay(day);
  return `${weekday.slice(0, 3)} ${date.replace(/ (\w{3})\w*$/, " $1")}`;
}

function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

/**
 * A plan from tomorrow up to the day before the test (the last
 * MAX_PLAN_DAYS days of it), one topic a day in turn, ending with mixed
 * practice and an early night. With no test date, three days.
 */
export function buildPlan(today: string, testDate: string | null, topics: string[]): string[] {
  const work = topics.length > 0 ? topics : ["the questions from today"];
  if (testDate && daysBetween(today, testDate) === 1) {
    return ["Tonight: the practice sheet below, then an early night."];
  }
  const lastDay = testDate ? addDays(testDate, -1) : addDays(today, 3);
  const total = daysBetween(today, lastDay);
  const first = Math.max(1, total - MAX_PLAN_DAYS + 1);
  const lines: string[] = [];
  for (let i = first; i <= total; i++) {
    const day = addDays(today, i);
    const what = testDate && i === total ? "mixed practice from the sheet, then an early night" : work[(i - first) % work.length];
    lines.push(`${shortDay(day)}: ${what}`);
  }
  return lines;
}

/** The text sent when the call ends. */
export function packBody(today: string, input: PackInput, practice: PracticeItem[], mistake: string, question: string): string {
  const head = input.testDate ? `Kopallo study pack for your test on ${shortDay(input.testDate)}.` : "Kopallo study pack.";
  const parts = [head, `Watch out: ${mistake.replace(/[.!]?$/, ".")}`, `Plan: ${buildPlan(today, input.testDate, input.topics).join(". ")}.`];
  const qs = practice.length > 0 ? practice : [];
  if (qs.length > 0) {
    parts.push(`Practice: ${qs.map((p, i) => `${i + 1}) ${p.question}`).join(" ")}`);
    parts.push(`Answers: ${qs.map((p, i) => `${i + 1}) ${p.answer}`).join(" ")}`);
  } else {
    parts.push(`Try this: ${question}`);
  }
  return parts.join("\n");
}

/** When to send the test reminder: 18:00 the evening before, if that is still ahead. */
export function reminderTime(testDate: string, zone: string, now: number): number | null {
  const at = localToMs(addDays(testDate, -1), REMINDER_TIME, zone);
  return at !== null && at > now + MIN_REMINDER_LEAD_MS ? at : null;
}

export function reminderBody(mistake: string): string {
  return `Kopallo: your maths test is tomorrow. Remember: ${mistake.replace(/[.!]?$/, ".")} Get some sleep. Good luck! Text STOP to stop these.`;
}

export interface ReminderDeps extends CallbackDeps {
  cfg: Config;
  store: CallStore;
}

/** Books the evening-before reminder text, replacing any earlier one. Needs callbacks' scheduler and RECAP_FROM. */
export async function bookReminder(
  deps: ReminderDeps,
  req: { callerKey: string; learner: string; dueAt: number; body: string },
): Promise<boolean> {
  const { cfg, store } = deps;
  if (!cfg.recapFrom || !cfg.schedulerRoleArn || !cfg.callbackTargetArn || !reachable(req.learner, cfg.recapCountries)) return false;
  await cancelReminder(deps, req.callerKey);
  const id = `${REMINDER_ID_PREFIX}${deps.newId()}`;
  const keepUntil = Math.floor(req.dueAt / 1000) + 24 * 60 * 60;
  await store.putRecord(reminderKey(id), { learner: seal(cfg.callerHashSecret, req.learner), body: req.body, callerKey: req.callerKey }, keepUntil);
  await store.putRecord(nextReminderKey(req.callerKey), { id }, keepUntil);
  try {
    await deps.ports.createSchedule(scheduleName(id), new Date(req.dueAt), { kind: "reminder", id });
  } catch (err) {
    await store.deleteRecord(reminderKey(id));
    await store.deleteRecord(nextReminderKey(req.callerKey));
    deps.log("reminder_schedule_failed", { error: err instanceof Error ? err.name : "unknown" });
    return false;
  }
  deps.log("reminder_booked", { inSeconds: Math.floor((req.dueAt - deps.now()) / 1000) });
  return true;
}

/** Cancels the learner's reminder text, if any. True if there was one. */
export async function cancelReminder(deps: ReminderDeps, callerKey: string): Promise<boolean> {
  const { store } = deps;
  const next = await store.takeRecord(nextReminderKey(callerKey), Math.floor(deps.now() / 1000));
  if (!next || typeof next.id !== "string") return false;
  await store.deleteRecord(reminderKey(next.id));
  await deps.ports.deleteSchedule(scheduleName(next.id)).catch(() => undefined);
  deps.log("reminder_cancelled");
  return true;
}

/** Sends a reminder text when its schedule fires. A cancelled reminder has no record, so nothing is sent. */
export async function runReminder(deps: ReminderDeps, id: string): Promise<"sent" | "gone" | "unreachable" | "failed"> {
  const { cfg, store } = deps;
  const rec = await store.takeRecord(reminderKey(id), Math.floor(deps.now() / 1000));
  if (!rec) {
    deps.log("reminder_gone", { id });
    return "gone";
  }
  if (typeof rec.callerKey === "string") {
    const next = await store.getRecord(nextReminderKey(rec.callerKey), Math.floor(deps.now() / 1000));
    if (next?.id === id) await store.deleteRecord(nextReminderKey(rec.callerKey));
  }
  const learner = typeof rec.learner === "string" ? unseal(cfg.callerHashSecret, rec.learner) : null;
  if (!cfg.recapFrom || !learner || !reachable(learner, cfg.recapCountries) || typeof rec.body !== "string") {
    deps.log("reminder_unreachable", { id });
    return "unreachable";
  }
  try {
    await deps.ports.sendSms(learner, cfg.recapFrom, rec.body);
    deps.log("reminder_sent", { id });
    return "sent";
  } catch (err) {
    deps.log("reminder_failed", { id, error: err instanceof Error ? err.message.slice(0, 160) : "unknown" });
    return "failed";
  }
}

/** The learner's calendar day, for working out the plan. */
export function todayFor(now: number, zone: string): string {
  return dateIn(now, zone);
}

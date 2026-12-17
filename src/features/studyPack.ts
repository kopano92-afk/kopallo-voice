import type { CallStore } from "../store/types";
import { checkCalculus } from "./calculus";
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
 * - Or, if they choose, a short text every plan day at a time they pick
 *   (07:00 to 20:00 their time): what to practise that day, built from what
 *   they got wrong. Texts go out from our number, so the learner never has
 *   to text in first. Only one is ever waiting in the scheduler: each one
 *   books the next when it is sent.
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
  /** HH:MM, their time, for daily texts and calendar events. */
  dailyTime: string | null;
  dailyTexts: boolean;
  calendar: boolean;
}

/** The hours (their time) a daily text or calendar event may be set for. */
export interface TextHours {
  first: number;
  last: number;
}
const DEFAULT_HOURS: TextHours = { first: 7, last: 20 };
/** Never more than this many reminder texts to one learner in a day, however often they rebook. */
export const MAX_REMINDERS_PER_DAY = 2;

/** Plain printable text only: it goes into an SMS. */
function plain(value: unknown, max: number): string | null {
  const t = cleanNote(value, max);
  return t && /^[\x20-\x7E]+$/.test(t) ? t : null;
}

/** Reads the study-pack fields of the recap tool. Null fields when absent; an error string when malformed. */
export function readPackInput(input: Record<string, unknown>, today: string, hours: TextHours = DEFAULT_HOURS): PackInput | string {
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

  const dailyTexts = input.daily_texts === true;
  const calendar = input.calendar === true;
  let dailyTime: string | null = null;
  if (input.daily_time !== undefined && input.daily_time !== "") {
    const m = typeof input.daily_time === "string" ? /^(\d{1,2}):(\d{2})$/.exec(input.daily_time.trim()) : null;
    const h = m ? Number(m[1]) : -1;
    const min = m ? Number(m[2]) : -1;
    const inHours = h >= hours.first && min >= 0 && min <= 59 && (h < hours.last || (h === hours.last && min === 0));
    if (!inHours) return `give daily_time as HH:MM between ${pad(hours.first)}:00 and ${pad(hours.last)}:00, their time (no texts at night)`;
    dailyTime = `${pad(h)}:${pad(min)}`;
  }
  if ((dailyTexts || calendar) && !dailyTime) {
    return `ask the learner what time suits them each day, between ${pad(hours.first)}:00 and ${pad(hours.last)}:00, and give it as daily_time`;
  }

  return { testDate, topics, practice, reminder: input.reminder === true, dailyTime, dailyTexts, calendar };
}

const pad = (n: number) => String(n).padStart(2, "0");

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
    // Calculus (derivatives, tangents, turning points, optimisation) has its own checker.
    const calc = checkCalculus(item);
    const maths = mathsOf(item.question);
    let ok = false;
    try {
      ok = calc ?? (maths.length > 0 && checkSteps([maths, item.answer]).allVerified);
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

export interface PlanDay {
  /** YYYY-MM-DD, their calendar. */
  day: string;
  /** What to work on that day. */
  what: string;
  /** The last day before the test (or tonight, for a test tomorrow). */
  last: boolean;
}

/**
 * The plan's days, from tomorrow up to the day before the test (the last
 * MAX_PLAN_DAYS days of it), one topic a day in turn, ending with mixed
 * practice and an early night. With no test date, three days. A test
 * tomorrow gives one day: today.
 */
export function planDays(today: string, testDate: string | null, topics: string[]): PlanDay[] {
  const work = topics.length > 0 ? topics : ["the questions from today"];
  if (testDate && daysBetween(today, testDate) === 1) {
    return [{ day: today, what: "the practice sheet, then an early night", last: true }];
  }
  const lastDay = testDate ? addDays(testDate, -1) : addDays(today, 3);
  const total = daysBetween(today, lastDay);
  const first = Math.max(1, total - MAX_PLAN_DAYS + 1);
  const days: PlanDay[] = [];
  for (let i = first; i <= total; i++) {
    const last = Boolean(testDate) && i === total;
    days.push({ day: addDays(today, i), what: last ? "mixed practice from the sheet, then an early night" : work[(i - first) % work.length], last });
  }
  return days;
}

/** The plan as lines of the study pack text. */
export function buildPlan(today: string, testDate: string | null, topics: string[]): string[] {
  if (testDate && daysBetween(today, testDate) === 1) return ["Tonight: the practice sheet below, then an early night."];
  return planDays(today, testDate, topics).map((d) => `${shortDay(d.day)}: ${d.what}`);
}

/** The text sent when the call ends. */
export function packBody(today: string, input: PackInput, practice: PracticeItem[], mistake: string, question: string, planUrl: string | null = null): string {
  const head = input.testDate ? `Kopallo study pack for your test on ${shortDay(input.testDate)}.` : "Kopallo study pack.";
  const parts = [head, `Watch out: ${mistake.replace(/[.!]?$/, ".")}`, `Plan: ${buildPlan(today, input.testDate, input.topics).join(". ")}.`];
  const qs = practice.length > 0 ? practice : [];
  if (qs.length > 0) {
    parts.push(`Practice: ${qs.map((p, i) => `${i + 1}) ${p.question}`).join(" ")}`);
    parts.push(`Answers: ${qs.map((p, i) => `${i + 1}) ${p.answer}`).join(" ")}`);
  } else {
    parts.push(`Try this: ${question}`);
  }
  if (planUrl) parts.push(`Your plan${input.calendar ? " and calendar" : ""}: ${planUrl}`);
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

export interface PlannedText {
  /** Epoch ms. */
  at: number;
  body: string;
}

function stopWords(planUrl: string | null): string {
  return planUrl ? ` To stop these, reply STOP or open ${planUrl}` : " To stop these, reply STOP.";
}

/**
 * One short text for each plan day at the time the learner chose: that
 * day's topic and a checked practice question, and on the last day a
 * reminder of the test and their mistake. Days whose time has already
 * passed are left out.
 */
export function dailyTexts(
  today: string,
  input: PackInput,
  practice: PracticeItem[],
  mistake: string,
  question: string,
  zone: string,
  now: number,
  planUrl: string | null,
): PlannedText[] {
  if (!input.dailyTime) return [];
  const qs = practice.length > 0 ? practice.map((p) => p.question) : [question];
  const out: PlannedText[] = [];
  planDays(today, input.testDate, input.topics).forEach((d, i) => {
    const at = localToMs(d.day, input.dailyTime as string, zone);
    if (at === null || at <= now + MIN_REMINDER_LEAD_MS) return;
    const body = d.last && input.testDate
      ? `Kopallo: your maths test is tomorrow! Today do mixed practice from your sheet, then get an early night. Remember: ${mistake.replace(/[.!]?$/, ".")}`
      : `Kopallo, ${shortDay(d.day)}: today practise ${d.what}. Try: ${qs[i % qs.length]}. The answers are in your study pack.`;
    out.push({ at, body: body + stopWords(planUrl) });
  });
  return out;
}

/** Calendar events for the plan, one a day at the learner's time. */
export function planEvents(today: string, input: PackInput, practice: PracticeItem[], question: string, zone: string, now: number): { at: number; title: string; detail: string }[] {
  if (!input.dailyTime) return [];
  const qs = practice.length > 0 ? practice.map((p) => p.question) : [question];
  const out: { at: number; title: string; detail: string }[] = [];
  planDays(today, input.testDate, input.topics).forEach((d, i) => {
    const at = localToMs(d.day, input.dailyTime as string, zone);
    if (at === null || at <= now) return;
    out.push(
      d.last && input.testDate
        ? { at, title: "Maths: mixed practice (test tomorrow)", detail: "Mixed practice from your Kopallo study pack, then an early night." }
        : { at, title: `Maths: ${d.what}`, detail: `Practise ${d.what}. Try: ${qs[i % qs.length]}` },
    );
  });
  return out;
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
  return (await bookTexts(deps, { callerKey: req.callerKey, learner: req.learner, texts: [{ at: req.dueAt, body: req.body }] })) > 0;
}

const encodeText = (t: PlannedText) => `${t.at}|${t.body}`;
function decodeText(s: unknown): PlannedText | null {
  if (typeof s !== "string") return null;
  const bar = s.indexOf("|");
  const at = Number(s.slice(0, bar));
  return bar > 0 && Number.isFinite(at) ? { at, body: s.slice(bar + 1) } : null;
}

/**
 * Books a run of reminder texts (one a day, or just one), replacing any the
 * learner already had. Only the first is put in the scheduler; each one
 * books the next when it is sent. Returns how many texts are booked.
 */
export async function bookTexts(deps: ReminderDeps, req: { callerKey: string; learner: string; texts: PlannedText[] }): Promise<number> {
  const { cfg } = deps;
  if (!cfg.recapFrom || !cfg.schedulerRoleArn || !cfg.callbackTargetArn || !reachable(req.learner, cfg.recapCountries)) return 0;
  await cancelReminder(deps, req.callerKey);
  const texts = req.texts.filter((t) => t.at > deps.now() + MIN_REMINDER_LEAD_MS).sort((a, b) => a.at - b.at);
  if (texts.length === 0) return 0;
  const ok = await scheduleNext(deps, req.callerKey, seal(cfg.callerHashSecret, req.learner), texts);
  if (!ok) return 0;
  deps.log("reminder_booked", { inSeconds: Math.floor((texts[0].at - deps.now()) / 1000), texts: texts.length });
  return texts.length;
}

/** Puts the first of `texts` in the scheduler, with the rest kept beside it. */
async function scheduleNext(deps: ReminderDeps, callerKey: string, learnerSealed: string, texts: PlannedText[]): Promise<boolean> {
  const { store } = deps;
  const [first, ...rest] = texts;
  const id = `${REMINDER_ID_PREFIX}${deps.newId()}`;
  const keepUntil = Math.floor(texts[texts.length - 1].at / 1000) + 24 * 60 * 60;
  await store.putRecord(reminderKey(id), { learner: learnerSealed, body: first.body, callerKey, rest: rest.map(encodeText) }, keepUntil);
  await store.putRecord(nextReminderKey(callerKey), { id }, keepUntil);
  try {
    await deps.ports.createSchedule(scheduleName(id), new Date(first.at), { kind: "reminder", id });
  } catch (err) {
    await store.deleteRecord(reminderKey(id));
    await store.deleteRecord(nextReminderKey(callerKey));
    deps.log("reminder_schedule_failed", { error: err instanceof Error ? err.name : "unknown" });
    return false;
  }
  return true;
}

/** Whether the learner has reminder texts waiting. */
export async function hasReminders(deps: Pick<ReminderDeps, "store" | "now">, callerKey: string): Promise<boolean> {
  const next = await deps.store.getRecord(nextReminderKey(callerKey), Math.floor(deps.now() / 1000));
  return Boolean(next && typeof next.id === "string");
}

/** Cancels the learner's reminder texts, if any. True if there were some. */
export async function cancelReminder(deps: ReminderDeps, callerKey: string): Promise<boolean> {
  const { store } = deps;
  const next = await store.takeRecord(nextReminderKey(callerKey), Math.floor(deps.now() / 1000));
  if (!next || typeof next.id !== "string") return false;
  await store.deleteRecord(reminderKey(next.id));
  await deps.ports.deleteSchedule(scheduleName(next.id)).catch(() => undefined);
  deps.log("reminder_cancelled");
  return true;
}

/**
 * Sends a reminder text when its schedule fires, then books the next one
 * of the run. A cancelled reminder has no record, so nothing is sent. A
 * learner who replied STOP (Twilio error 21610) gets nothing more.
 */
export async function runReminder(deps: ReminderDeps, id: string): Promise<"sent" | "gone" | "unreachable" | "failed" | "limit"> {
  const { cfg, store } = deps;
  const nowSec = Math.floor(deps.now() / 1000);
  const rec = await store.takeRecord(reminderKey(id), nowSec);
  if (!rec) {
    deps.log("reminder_gone", { id });
    return "gone";
  }
  const callerKey = typeof rec.callerKey === "string" ? rec.callerKey : null;
  if (callerKey) {
    const next = await store.getRecord(nextReminderKey(callerKey), nowSec);
    if (next?.id === id) await store.deleteRecord(nextReminderKey(callerKey));
  }
  const rest = Array.isArray(rec.rest) ? rec.rest.map(decodeText).filter((t): t is PlannedText => t !== null && t.at > deps.now() + 60_000) : [];
  const learnerSealed = typeof rec.learner === "string" ? rec.learner : null;
  const learner = learnerSealed ? unseal(cfg.callerHashSecret, learnerSealed) : null;
  if (!cfg.recapFrom || !learner || !learnerSealed || !reachable(learner, cfg.recapCountries) || typeof rec.body !== "string") {
    deps.log("reminder_unreachable", { id });
    return "unreachable";
  }
  const carryOn = async () => {
    if (callerKey && rest.length > 0) await scheduleNext(deps, callerKey, learnerSealed, rest);
  };
  const day = new Date(deps.now()).toISOString().slice(0, 10);
  if (callerKey && !(await store.countWithin(`remday#${callerKey}#${day}`, MAX_REMINDERS_PER_DAY, nowSec + 2 * 86_400))) {
    deps.log("reminder_limit", { id });
    await carryOn();
    return "limit";
  }
  try {
    await deps.ports.sendSms(learner, cfg.recapFrom, rec.body);
    deps.log("reminder_sent", { id, left: rest.length });
    await carryOn();
    return "sent";
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 21610 || /21610|replied with STOP|unsubscribed/i.test(message)) {
      deps.log("reminder_opted_out", { id });
      return "failed";
    }
    deps.log("reminder_failed", { id, error: message.slice(0, 160) || "unknown" });
    await carryOn();
    return "failed";
  }
}

/** The learner's calendar day, for working out the plan. */
export function todayFor(now: number, zone: string): string {
  return dateIn(now, zone);
}

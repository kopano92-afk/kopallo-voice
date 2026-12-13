import { randomInt } from "node:crypto";
import { dayKey, endOfDayPlus } from "../callerKey";
import type { RecordData } from "../store/types";
import type { Config } from "../config";
import type { CallbackDeps } from "./callbacks";

/**
 * Anonymous bullying reports, taken on a call.
 *
 * A report holds only what the learner said happened, where and when, and
 * whether they were in danger right then. It never holds the caller's
 * number, its hash, the call ID or the live call's ID, so a report can't be
 * traced back to who made it from what Kopallo stores. The limit on reports
 * per call is kept on the live call itself, which is deleted when the call
 * ends. Reports are deleted on their own after REPORT_DAYS.
 *
 * Who reads them: whoever holds REPORT_REVIEW_CODE, through GET /reports.
 * REPORT_NOTIFY_EMAIL, if set, gets an email with only the reference number
 * and whether it's urgent, never what the learner said.
 *
 * Reports are only offered when someone can read them: REPORT_DAYS above 0
 * and REPORT_REVIEW_CODE set. Otherwise a learner would be told an adult
 * reads their report when nobody could.
 */

export const MAX_WHAT = 600;
export const MAX_WHERE_WHEN = 120;
export const MAX_REPORTS_PER_CALL = 2;
export const MAX_CHECKS_PER_CALL = 5;
const REF_DIGITS = 8;

const reportKey = (ref: string) => `report#${ref}`;

export interface NewReport {
  what: string;
  where: string;
  when: string;
  urgent: boolean;
  /** How it came in: "phone" or "website". Never which number. */
  via: "phone" | "website";
}

export interface StoredReport extends NewReport {
  reference: string;
  /** The day it was filed (UTC), not the time, so it can't be matched to a call's logs to the second. */
  filedOn: string;
  seenOn: string | null;
}

export type ReportFailure = "off" | "invalid" | "limit" | "failed";

/** Reports are on only when they're kept and someone can read them. */
export function reportsOn(cfg: Pick<Config, "reportDays" | "reportReviewCode">): boolean {
  return cfg.reportDays > 0 && cfg.reportReviewCode !== null;
}

/**
 * A report's own words: plain text with no links, email addresses or long
 * runs of digits (phone or ID numbers). Names of other children aren't
 * stripped here; the tutor is told to describe people by role instead.
 */
export function cleanReportText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const t = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.length > max) return null;
  if (/@|https?:|www\.|\.(com|net|org|co\.za)\b/i.test(t)) return null;
  if (/[0-9]{7,}/.test(t.replace(/[\s().-]/g, ""))) return null;
  return t;
}

/** Eight digits, the first never zero, so it reads well aloud and over the phone. */
export function newReference(): string {
  let ref = String(randomInt(1, 10));
  for (let i = 1; i < REF_DIGITS; i++) ref += String(randomInt(0, 10));
  return ref;
}

export function validReference(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const digits = value.replace(/[\s-]/g, "");
  return /^[1-9][0-9]{7}$/.test(digits) ? digits : null;
}

const DIGIT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** "four eight two seven, three one zero five". */
export function spokenReference(ref: string): string {
  const say = (s: string) => [...s].map((d) => DIGIT_WORDS[Number(d)]).join(" ");
  return `${say(ref.slice(0, 4))}, ${say(ref.slice(4))}`;
}

function toStored(reference: string, d: RecordData): StoredReport {
  const s = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : "");
  return {
    reference,
    what: s("what"),
    where: s("where"),
    when: s("when"),
    urgent: d.urgent === 1,
    via: s("via") === "website" ? "website" : "phone",
    filedOn: s("filedOn"),
    seenOn: s("seenOn") || null,
  };
}

/** Files a report and returns its reference number. */
export async function fileReport(
  deps: CallbackDeps,
  connectionId: string,
  input: { what: unknown; where: unknown; when: unknown; urgent: unknown; via: "phone" | "website" },
): Promise<{ ok: true; reference: string } | { ok: false; reason: ReportFailure }> {
  const { cfg, store } = deps;
  if (!reportsOn(cfg)) return { ok: false, reason: "off" };
  const what = cleanReportText(input.what, MAX_WHAT);
  const where = cleanReportText(input.where, MAX_WHERE_WHEN);
  const when = cleanReportText(input.when, MAX_WHERE_WHEN);
  if (!what || !where || !when || typeof input.urgent !== "boolean") return { ok: false, reason: "invalid" };

  if (!(await store.countOnCall(connectionId, "reports", MAX_REPORTS_PER_CALL))) return { ok: false, reason: "limit" };
  const now = deps.now();
  if (!(await store.countWithin(`reports#${dayKey(now)}`, cfg.maxReportsPerDay, endOfDayPlus(now)))) {
    deps.log("report_daily_limit");
    return { ok: false, reason: "limit" };
  }

  const data: RecordData = {
    what,
    where,
    when,
    urgent: input.urgent ? 1 : 0,
    via: input.via,
    filedOn: dayKey(now),
  };
  const expiresAt = Math.floor(now / 1000) + cfg.reportDays * 86_400;
  data.keepUntil = expiresAt;
  for (let attempt = 0; attempt < 5; attempt++) {
    const reference = newReference();
    if (await store.createRecord(reportKey(reference), data, expiresAt)) {
      // Logged with no reference and no call ID, so the log can't link the two.
      deps.log("report_filed", { urgent: input.urgent });
      await notify(deps, reference, input.urgent);
      return { ok: true, reference };
    }
  }
  return { ok: false, reason: "failed" };
}

/** Tells the adult who reads reports that one came in. Never includes what the learner said. */
async function notify(deps: CallbackDeps, reference: string, urgent: boolean): Promise<void> {
  const { cfg } = deps;
  if (!cfg.reportNotifyEmail || !cfg.reportFromEmail) return;
  const subject = `${urgent ? "URGENT: " : ""}New Kopallo report ${reference}`;
  const body = [
    `A learner filed an anonymous report on a Kopallo call. Reference: ${reference}.`,
    urgent
      ? "The learner said they were in danger at the time. Kopallo gave them the emergency number and helplines first. Please read the report as soon as you can."
      : "The learner did not say they were in danger at the time.",
    "Read it through the Kopallo reviewer endpoint with your review code. This email holds no details of the report on purpose.",
  ].join("\n\n");
  try {
    await deps.ports.sendEmail(cfg.reportNotifyEmail, cfg.reportFromEmail, subject, body);
  } catch (err) {
    deps.log("report_notify_failed", { error: err instanceof Error ? err.name : "unknown" });
  }
}

/** A report's status for the learner who made it: only whether an adult has read it yet. */
export async function reportStatus(
  deps: CallbackDeps,
  connectionId: string,
  value: unknown,
): Promise<{ ok: true; found: false } | { ok: true; found: true; seenOn: string | null } | { ok: false; reason: ReportFailure }> {
  const { cfg, store } = deps;
  if (!reportsOn(cfg)) return { ok: false, reason: "off" };
  const reference = validReference(value);
  if (!reference) return { ok: false, reason: "invalid" };
  if (!(await store.countOnCall(connectionId, "checks", MAX_CHECKS_PER_CALL))) return { ok: false, reason: "limit" };
  const rec = await store.getRecord(reportKey(reference), Math.floor(deps.now() / 1000));
  if (!rec) return { ok: true, found: false };
  return { ok: true, found: true, seenOn: toStored(reference, rec).seenOn };
}

/** Every live report, urgent ones first, then newest first. For the reviewer endpoint. */
export async function listReports(deps: Pick<CallbackDeps, "store" | "now">, limit = 200): Promise<StoredReport[]> {
  const rows = await deps.store.listRecords("report#", Math.floor(deps.now() / 1000), limit);
  return rows
    .map((r) => toStored(r.key.slice("report#".length), r.data))
    .sort((a, b) => Number(b.urgent && !b.seenOn) - Number(a.urgent && !a.seenOn) || b.filedOn.localeCompare(a.filedOn));
}

/** Marks a report as read by an adult, keeping its expiry. False when there is no such report. */
export async function markSeen(deps: Pick<CallbackDeps, "cfg" | "store" | "now">, value: unknown): Promise<boolean> {
  const reference = validReference(value);
  if (!reference) return false;
  const nowS = Math.floor(deps.now() / 1000);
  const rec = await deps.store.getRecord(reportKey(reference), nowS);
  if (!rec) return false;
  if (typeof rec.seenOn === "string") return true;
  // Reading a report doesn't make it kept any longer.
  const expiresAt = typeof rec.keepUntil === "number" ? rec.keepUntil : nowS + deps.cfg.reportDays * 86_400;
  await deps.store.putRecord(reportKey(reference), { ...rec, seenOn: dayKey(deps.now()) }, expiresAt);
  return true;
}

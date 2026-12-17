import { createHash, randomBytes } from "node:crypto";
import type { CallStore } from "../store/types";
import type { Config } from "../config";
import { partsIn } from "./localTime";

/**
 * A private web page for a learner's study plan, for learners who have
 * internet. It is reached only by a link with an unguessable token, texted
 * in the study pack; there is no sign-in. The page shows the plan with no
 * name or phone number on it, offers the plan as a calendar file (iPhone
 * and most Samsung phones add it to their calendar) and one Google Calendar
 * link a day (for Android), and has a button to stop the reminder texts,
 * so a learner whose texts can't reach us can still stop them.
 *
 * Only a hash of the token is kept, and the page expires a day after the
 * last plan day (31 days at most).
 */

export interface PlanEvent {
  /** Epoch ms. */
  at: number;
  title: string;
  detail: string;
}

export interface Plan {
  callerKey: string;
  zone: string;
  events: PlanEvent[];
  keepUntil: number;
}

export const PLAN_TOKEN = /^[A-Za-z0-9_-]{22}$/;
const EVENT_MINUTES = 30;
const ALARM_MINUTES = 10;
const MAX_KEEP_SECONDS = 31 * 86_400;

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const planKey = (hash: string) => `plan#${hash}`;
const nextPlanKey = (callerKey: string) => `plannext#${callerKey}`;

export interface PlanDeps {
  cfg: Config;
  store: CallStore;
  now: () => number;
  log: (event: string, detail?: Record<string, unknown>) => void;
}

/** Makes the learner's plan page (replacing any earlier one) and returns its link. */
export async function createPlanLink(deps: PlanDeps, req: { callerKey: string; zone: string; events: PlanEvent[] }): Promise<string | null> {
  const { cfg, store } = deps;
  if (req.events.length === 0) return null;
  await deletePlan(deps, req.callerKey);
  const token = randomBytes(16).toString("base64url");
  const hash = hashOf(token);
  const nowSec = Math.floor(deps.now() / 1000);
  const lastSec = Math.floor(Math.max(...req.events.map((e) => e.at)) / 1000);
  const keepUntil = Math.min(lastSec + 86_400, nowSec + MAX_KEEP_SECONDS);
  await store.putRecord(
    planKey(hash),
    { callerKey: req.callerKey, zone: req.zone, events: req.events.map((e) => JSON.stringify(e)), keepUntil },
    keepUntil,
  );
  await store.putRecord(nextPlanKey(req.callerKey), { hash }, keepUntil);
  deps.log("plan_page_made", { events: req.events.length, days: Math.round((keepUntil - nowSec) / 86_400) });
  return `${cfg.publicBaseUrl}/p/${token}`;
}

/** Removes the learner's plan page, if any (when they ask to be forgotten, or make a new plan). */
export async function deletePlan(deps: Pick<PlanDeps, "store" | "now">, callerKey: string): Promise<void> {
  const next = await deps.store.takeRecord(nextPlanKey(callerKey), Math.floor(deps.now() / 1000));
  if (next && typeof next.hash === "string") await deps.store.deleteRecord(planKey(next.hash));
}

/** The plan a token opens, or null for a wrong or expired token. */
export async function readPlan(deps: Pick<PlanDeps, "store" | "now">, token: string): Promise<Plan | null> {
  if (!PLAN_TOKEN.test(token)) return null;
  return parsePlan(await deps.store.getRecord(planKey(hashOf(token)), Math.floor(deps.now() / 1000)));
}

/** The learner's current plan, found by their caller key, or null. */
export async function planFor(deps: Pick<PlanDeps, "store" | "now">, callerKey: string): Promise<Plan | null> {
  const nowSec = Math.floor(deps.now() / 1000);
  const next = await deps.store.getRecord(nextPlanKey(callerKey), nowSec);
  if (!next || typeof next.hash !== "string") return null;
  return parsePlan(await deps.store.getRecord(planKey(next.hash), nowSec));
}

function parsePlan(rec: Record<string, unknown> | null): Plan | null {
  if (!rec || typeof rec.callerKey !== "string" || typeof rec.zone !== "string" || !Array.isArray(rec.events)) return null;
  const events: PlanEvent[] = [];
  for (const raw of rec.events) {
    try {
      const e = JSON.parse(raw) as PlanEvent;
      if (Number.isFinite(e.at) && typeof e.title === "string" && typeof e.detail === "string") events.push(e);
    } catch {
      // a damaged line is skipped
    }
  }
  return { callerKey: rec.callerKey, zone: rec.zone, events, keepUntil: Number(rec.keepUntil) };
}

const utcStamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** Escapes text for an iCalendar property value (RFC 5545 3.3.11). */
function icsText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Folds an iCalendar line at 75 octets (RFC 5545 3.1). Our text is plain ASCII. */
function fold(line: string): string {
  const out: string[] = [];
  for (let i = 0; i < line.length; i += i === 0 ? 75 : 74) out.push((i === 0 ? "" : " ") + line.slice(i, i + (i === 0 ? 75 : 74)));
  return out.join("\r\n");
}

/** The plan as an iCalendar file: one 30-minute event a day, with an alert 10 minutes before. */
export function planIcs(token: string, events: PlanEvent[], now: number): string {
  const uidBase = hashOf(token).slice(0, 16);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Kopallo//Study plan//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:Kopallo study plan"];
  events.forEach((e, i) => {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${uidBase}-${i}@kopallo`,
      `DTSTAMP:${utcStamp(now)}`,
      `DTSTART:${utcStamp(e.at)}`,
      `DTEND:${utcStamp(e.at + EVENT_MINUTES * 60_000)}`,
      `SUMMARY:${icsText(e.title)}`,
      `DESCRIPTION:${icsText(e.detail)}`,
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${icsText(e.title)}`,
      `TRIGGER:-PT${ALARM_MINUTES}M`,
      "END:VALARM",
      "END:VEVENT",
    );
  });
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

/** A link that opens Google Calendar with one plan event filled in, for the learner to save. */
export function googleCalendarLink(e: PlanEvent): string {
  const q = new URLSearchParams({
    action: "TEMPLATE",
    text: e.title,
    dates: `${utcStamp(e.at)}/${utcStamp(e.at + EVENT_MINUTES * 60_000)}`,
    details: e.detail,
  });
  return `https://calendar.google.com/calendar/render?${q.toString()}`;
}

const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function when(ms: number, zone: string): string {
  const p = partsIn(ms, zone);
  const month = new Intl.DateTimeFormat("en-GB", { timeZone: zone, month: "short" }).format(new Date(ms));
  return `${p.weekday.slice(0, 3)} ${p.day} ${month}, ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${html(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:1.5rem auto;padding:0 1rem;line-height:1.5}li{margin:.6rem 0}a.button,button{display:inline-block;padding:.6rem 1rem;border-radius:.5rem;border:1px solid #555;background:#fff;font-size:1rem;color:#111;text-decoration:none}small{color:#555}</style></head><body>${body}</body></html>`;
}

/** The plan page. */
export function planPage(token: string, plan: Plan, remindersOn: boolean, now: number): string {
  const upcoming = plan.events.filter((e) => e.at + EVENT_MINUTES * 60_000 > now);
  const items = upcoming
    .map((e) => `<li><strong>${html(when(e.at, plan.zone))}</strong><br>${html(e.title)}<br><small>${html(e.detail)}</small><br><a href="${html(googleCalendarLink(e))}" rel="noopener noreferrer">Add to Google Calendar</a></li>`)
    .join("");
  const list = upcoming.length > 0 ? `<ol>${items}</ol>` : "<p>Your plan days have passed. Good luck!</p>";
  const calendar = upcoming.length > 0 ? `<p><a class="button" href="/p/${token}/calendar.ics">Add all to my calendar</a><br><small>Works on iPhone and most Samsung phones. On other Android phones, use the Google Calendar link under each day.</small></p>` : "";
  const stop = remindersOn
    ? `<form method="post" action="/p/${token}/stop"><button type="submit">Stop my reminder texts</button></form>`
    : "<p><small>No reminder texts are booked.</small></p>";
  return page("Kopallo study plan", `<h1>Your Kopallo study plan</h1>${list}${calendar}${stop}<p><small>This private page goes away after your plan ends. Kopallo never asks for your password or money.</small></p>`);
}

export function stoppedPage(): string {
  return page("Reminders stopped", "<h1>Your reminder texts are stopped</h1><p>Kopallo won't send you any more. You can still call Kopallo any time.</p>");
}

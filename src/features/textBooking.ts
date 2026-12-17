import type { AppContext } from "../context";
import { callerKey, dayKey, endOfDayPlus } from "../callerKey";
import { bookCallback, cancelCallback, type BookFailure, type BookResult } from "./callbacks";
import { localToMs, nowWords, sayWhen } from "./localTime";
import { callbacksOn, lineFor, reachable, timeZoneFor } from "./reach";
import { cancelReminder } from "./studyPack";
import { zoneLabel } from "./words";

/**
 * Twilio's own opt-out and help words. Twilio answers these itself on US
 * numbers, so Kopallo stays quiet; an opt-out also cancels a booked call.
 */
const OPT_OUT = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "revoke", "optout"]);
const TWILIO_WORDS = new Set([...OPT_OUT, "start", "unstop", "yes", "help", "info"]);

export const TEXT_HELP =
  'Hi, it\'s Kopallo, your AI maths homework buddy. Text when you want me to phone you, like "call me now", "call me in 10 minutes" or "call me tomorrow at 4pm".';
const CANCEL_HINT = 'To cancel, text "cancel my call".';

function failureText(ctx: AppContext, reason: BookFailure): string {
  const { cfg } = ctx;
  switch (reason) {
    case "too-soon":
      return `That time has passed. ${TEXT_HELP}`;
    case "outside-hours":
      return `I can only phone between ${cfg.callbackFirstHour}:00 and ${cfg.callbackLastHour}:00 your time, or within 15 minutes of your text. Please pick another time.`;
    case "too-far":
      return `I can book up to ${cfg.callbackMaxDaysAhead} days ahead. Please pick a sooner day.`;
    case "limit":
      return "You've booked the most calls for today. Please try again tomorrow.";
    case "bad-time":
      return TEXT_HELP;
    default:
      return "Sorry, I couldn't book that just now. Please try again in a few minutes.";
  }
}

function bookedText(r: Extract<BookResult, { ok: true }>, now: number): string {
  const minutes = Math.max(1, Math.round((r.dueAt - now) / 60_000));
  const when =
    r.dueAt - now <= 15 * 60_000
      ? `in about ${minutes} minute${minutes === 1 ? "" : "s"}`
      : `on ${sayWhen(r.dueAt, r.zone)}, ${zoneLabel(r.dueAt, r.zone)}`;
  return `Kopallo will phone you ${when}. Have your homework ready! ${CANCEL_HINT}`;
}

/**
 * Answers a text sent to one of Kopallo's numbers: books, moves or cancels
 * a call. Returns the reply to send, or null to send nothing.
 */
export async function answerText(ctx: AppContext, from: string, to: string, body: string): Promise<string | null> {
  const { cfg, store } = ctx;
  if (!callbacksOn(cfg) || !reachable(from, cfg.callbackCountries)) return null;
  const key = callerKey(cfg.callerHashSecret, from);
  const deps = { cfg, store, ports: ctx.ports, now: ctx.turn.now, newId: ctx.newId, log: ctx.turn.log };
  const word = body.trim().toLowerCase().replace(/[.!]+$/, "");

  if (TWILIO_WORDS.has(word)) {
    if (OPT_OUT.has(word)) {
      await cancelCallback(deps, key, "booked");
      await cancelCallback(deps, key, "check");
      await cancelReminder(deps, key);
    }
    return null;
  }

  const now = ctx.turn.now();
  if (!(await store.countWithin(`textreplies#${key}#${dayKey(now)}`, cfg.maxTextRepliesPerCallerPerDay, endOfDayPlus(now)))) {
    ctx.turn.log("text_reply_limit");
    return null;
  }

  const zone = timeZoneFor(cfg, from);
  let request;
  try {
    request = await ctx.readBookingText(body, `${nowWords(now, zone)}, ${zoneLabel(now, zone)}`);
  } catch (err) {
    ctx.turn.log("text_read_failed", { error: err instanceof Error ? err.name : "unknown" });
    return "Sorry, I couldn't read that just now. Please try again in a minute.";
  }

  if (request.action === "cancel") {
    const had = (await cancelCallback(deps, key, "booked")) || (await cancelCallback(deps, key, "check"));
    return had ? "Your Kopallo call is cancelled." : "You don't have a Kopallo call booked.";
  }
  if (request.action !== "call") return TEXT_HELP;

  const dueAt =
    request.when === "soon" ? now + Math.max(1, request.minutesFromNow) * 60_000 : localToMs(request.date, request.time, zone);
  if (dueAt === null) return TEXT_HELP;
  const r = await bookCallback(deps, { callerKey: key, learner: from, line: lineFor(cfg, to), dueAt, kind: "booked" });
  return r.ok ? bookedText(r, now) : failureText(ctx, r.reason);
}

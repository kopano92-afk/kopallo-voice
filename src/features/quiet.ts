import type { AppContext, Job, QuietReason } from "../context";
import { endSession } from "../twilio/messages";
import { runTurn, BUSY_DEFAULT, END_QUIET, QUIET_NOTE_HEAD } from "../tutor/turn";
import { timerRunning } from "./timer";
import { hangUpIfAiEnded } from "./goodbye";

/**
 * What Kopallo does when the line goes quiet. ConversationRelay sends
 * nothing while a caller is silent (Twilio's docs say to keep your own
 * timer), so after each reply, after the greeting, and after an
 * interruption that brought no words, a short asynchronous job waits and
 * then looks at the call:
 *   - if the learner said anything meanwhile, it does nothing;
 *   - the first time, the tutor checks in with one short sentence
 *     ("take your time, I'm here"), in whatever language the call is in;
 *   - if it's still quiet after that, Kopallo says goodbye and hangs up.
 */

export type QuietJob = Extract<Job, { kind: "quiet" }>;

/** Roughly how long the caller takes to hear `text` (about 14 characters a second). */
export function speakingMs(text: string): number {
  return Math.min(40_000, Math.round((text.length / 14) * 1000));
}

/** A job is never asked to wait longer than this, so it ends well inside the Lambda's 2-minute timeout. */
export const MAX_WAIT_MS = 90_000;

/** The wait before the first check-in, or null when silence handling is off. */
export function firstQuietJob(
  quietSeconds: number,
  connectionId: string,
  marker: string,
  why: QuietReason,
  stillToHear: string,
): QuietJob | null {
  if (quietSeconds <= 0) return null;
  // After an interruption the learner was about to talk, so the wait is shorter.
  const quiet = why === "interrupt" ? Math.max(5_000, (quietSeconds * 1000) / 2) : quietSeconds * 1000;
  return { kind: "quiet", connectionId, marker, round: 1, why, waitMs: Math.min(MAX_WAIT_MS, speakingMs(stillToHear) + quiet) };
}

function note(why: QuietReason, seconds: number): string {
  const head = QUIET_NOTE_HEAD;
  switch (why) {
    case "greeting":
      return `${head} the learner hasn't said anything for about ${seconds} seconds since your greeting. They may be shy or not sure what to say. In one short, friendly sentence, check they can hear you and ask what maths they're working on.)`;
    case "busy":
      return `${head} a moment ago the AI was too busy to answer, so you told the learner you'd answer in a few seconds. Answer what they said now, briefly, as if nothing went wrong. Don't ask them to say it again.)`;
    case "interrupt":
      return `${head} something on the line cut you off, but no words came through, maybe a cough or a noise. In one short sentence, ask whether they said something, and offer to carry on from where you stopped.)`;
    default:
      return `${head} the line has been quiet for about ${seconds} seconds since your last reply. They may be thinking or writing. In one short sentence, say they can take their time and you're here, or check they're still there. Don't repeat your last answer.)`;
  }
}

/** The text of the newest reply in the call, to judge how long it takes to hear. */
function lastReplyText(history: { role: string; content: unknown }[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
        .join("");
    }
    return "";
  }
  return "";
}

/** Starts the wait after a reply the tutor finished, unless silence handling is off. */
export async function watchAfterReply(ctx: AppContext, connectionId: string, turnId: string): Promise<void> {
  const call = await ctx.store.getCall(connectionId);
  if (!call || call.activeTurn !== turnId) return;
  const job = firstQuietJob(ctx.cfg.quietSeconds, connectionId, turnId, "reply", lastReplyText(call.history));
  if (job) await startQuiet(ctx, job);
}

export async function startQuiet(ctx: AppContext, job: QuietJob): Promise<void> {
  try {
    await ctx.startJob(job);
  } catch (err) {
    // A missed check-in must never break the call.
    ctx.turn.log("quiet_job_failed", { error: err instanceof Error ? err.name : "unknown" });
  }
}

/** How often a waiting job looks at the call. */
export const QUIET_STEP_MS = 2_000;

export type QuietOutcome = "gone" | "spoke" | "checked-in" | "ended" | "off" | "timer" | "answered" | "still-busy";

/** How long after "give me a few seconds" Kopallo tries again, on top of the time it takes to say it. */
export const BUSY_RETRY_MS = 8_000;

/**
 * After a turn where every AI was busy (free per-minute limits): the
 * learner heard "give me a few seconds", and their words were kept. This
 * waits a few seconds and answers them, unless they spoke again (their new
 * words then get answered together with the kept ones). A second busy
 * try waits a little longer; after that Kopallo waits for the learner.
 */
export function busyRetryJob(connectionId: string, marker: string, said: string, round: 1 | 2 = 1): QuietJob {
  return { kind: "quiet", connectionId, marker, round, why: "busy", waitMs: Math.min(MAX_WAIT_MS, speakingMs(said) + BUSY_RETRY_MS * round) };
}

export async function runQuiet(ctx: AppContext, job: QuietJob): Promise<QuietOutcome> {
  if (job.why === "busy") return runBusyRetry(ctx, job);
  if (ctx.cfg.quietSeconds <= 0) return "off";
  // Wait in short steps and stop as soon as the learner says anything, so a
  // superseded wait doesn't keep a Lambda running (new AWS accounts may only
  // allow a few Lambda runs at once).
  let left = Math.min(MAX_WAIT_MS, Math.max(0, job.waitMs));
  while (left > 0) {
    const step = Math.min(QUIET_STEP_MS, left);
    await ctx.turn.sleep(step);
    left -= step;
    if (left > 0 && !(await ctx.store.isActive(job.connectionId, job.marker))) break;
  }
  const call = await ctx.store.getCall(job.connectionId);
  if (!call) return "gone";
  // Anything the learner said, a photo, or an interruption changes the active turn.
  if (call.activeTurn !== job.marker) return "spoke";
  // The learner asked for quiet time: the timer checks back when it ends.
  if (await timerRunning(ctx.store, job.connectionId, ctx.turn.now())) return "timer";

  if (job.round === 2) {
    await ctx.turn.send(job.connectionId, endSession(END_QUIET));
    ctx.turn.log("call_quiet_end", { connectionId: job.connectionId });
    return "ended";
  }

  const turnId = ctx.newId();
  // Only if the learner still hasn't said anything: a prompt that arrives in
  // this moment must never be answered with "take your time".
  if (!(await ctx.store.enqueueIfActive(job.connectionId, note(job.why, ctx.cfg.quietSeconds), turnId, job.marker))) return "spoke";
  const outcome = await runTurn(ctx.turn, job.connectionId, turnId);
  ctx.turn.log("quiet_check_in", { connectionId: job.connectionId, why: job.why, outcome });
  if (outcome !== "answered") return "checked-in";
  // A check-in to a voicemail box can end with the AI saying it is ending the call: Kopallo does.
  if ((await hangUpIfAiEnded(ctx, job.connectionId, turnId)) !== "none") return "ended";

  const after = await ctx.store.getCall(job.connectionId);
  if (!after || after.activeTurn !== turnId) return "checked-in";
  // A longer wait before hanging up (they may be writing), but not so long that it seems Kopallo never hangs up.
  const waitMs = Math.min(MAX_WAIT_MS, speakingMs(lastReplyText(after.history)) + ctx.cfg.quietSeconds * 1500);
  await startQuiet(ctx, { kind: "quiet", connectionId: job.connectionId, marker: turnId, round: 2, why: job.why, waitMs });
  return "checked-in";
}

/** Answers the learner's kept words after "give me a few seconds" (see busyRetryJob). */
async function runBusyRetry(ctx: AppContext, job: QuietJob): Promise<QuietOutcome> {
  let left = Math.min(MAX_WAIT_MS, Math.max(0, job.waitMs));
  while (left > 0) {
    const step = Math.min(QUIET_STEP_MS, left);
    await ctx.turn.sleep(step);
    left -= step;
    if (!(await ctx.store.isActive(job.connectionId, job.marker))) return "spoke";
  }
  const turnId = ctx.newId();
  if (!(await ctx.store.enqueueIfActive(job.connectionId, note("busy", 0), turnId, job.marker))) return "spoke";
  const outcome = await runTurn(ctx.turn, job.connectionId, turnId);
  ctx.turn.log("busy_retry", { connectionId: job.connectionId, round: job.round, outcome });
  if (outcome === "answered") {
    if ((await hangUpIfAiEnded(ctx, job.connectionId, turnId)) !== "none") return "ended";
    await watchAfterReply(ctx, job.connectionId, turnId);
    return "answered";
  }
  if (outcome === "unavailable" && job.round === 1) {
    await startQuiet(ctx, busyRetryJob(job.connectionId, turnId, BUSY_DEFAULT, 2));
  }
  return "still-busy";
}

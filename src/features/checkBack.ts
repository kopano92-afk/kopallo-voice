import { bookCallback, checkKey, type BookResult, type CallbackDeps } from "./callbacks";

/**
 * Hang up and call back: "give me 5 minutes to try these".
 *
 * Instead of keeping the line open while the learner works in silence
 * (paying for every quiet minute on both ends), Kopallo says when it will
 * ring back, hangs up, and calls again through the same EventBridge
 * Scheduler callback as a booked call. The callback opens with "time's up"
 * and marks their answers, from the checked practice set when there is one.
 *
 * Only after the learner agrees, only to the number they're on, and only
 * when callbacks reach that number; short waits (under 2 minutes), or a call
 * that can't be rung back, use the in-call quiet timer instead. A check-back
 * that comes due while the learner is on a call with Kopallo isn't rung.
 * The hang-up itself is hangUpForCheckBack in goodbye.ts.
 */

export const MIN_CHECK_BACK_MINUTES = 2;
export const MAX_CHECK_BACK_MINUTES = 30;

/** Set when a check-back is booked on this call: Kopallo hangs up after the reply that says so. */
export const checkHangKey = (connectionId: string) => `checkhang#${connectionId}`;

export interface CheckBackRequest {
  connectionId: string;
  callerKey: string;
  learner: string;
  line: string;
  minutes: number;
  /** What they're working on, when there is no practice set. */
  about: string | null;
  /** The practice set to mark, if any. */
  setId: string | null;
}

/** Books the check-back callback and marks this call to hang up after the next reply. */
export async function bookCheckBack(deps: CallbackDeps, req: CheckBackRequest): Promise<BookResult> {
  const now = deps.now();
  const dueAt = now + req.minutes * 60_000;
  const r = await bookCallback(deps, { callerKey: req.callerKey, learner: req.learner, line: req.line, dueAt, kind: "check" });
  if (!r.ok) return r;
  const data: Record<string, string | number> = { dueAt: r.dueAt, minutes: req.minutes };
  if (req.about) data.about = req.about;
  if (req.setId) data.setId = req.setId;
  const nowSec = Math.floor(now / 1000);
  await deps.store.putRecord(checkKey(req.callerKey), data, Math.floor(r.dueAt / 1000) + 2 * 3600);
  await deps.store.putRecord(checkHangKey(req.connectionId), { dueAt: r.dueAt }, nowSec + 600);
  deps.log("check_back_booked", { minutes: req.minutes, practice: req.setId !== null });
  return r;
}

import type { AppContext } from "../context";
import { runTurn } from "../tutor/turn";
import { MAX_WAIT_MS, QUIET_STEP_MS, watchAfterReply } from "../features/quiet";
import { readTimer, timeUpNote, timerKey, type TimerJob } from "../features/timer";

export type TimerOutcome = "gone" | "cancelled" | "chained" | "time-up";

/** The background run: waits for the timer, in steps, then has the tutor check back. */
export async function runTimer(ctx: AppContext, job: TimerJob): Promise<TimerOutcome> {
  const { store } = ctx;
  const t = await readTimer(store, job.connectionId, ctx.turn.now());
  if (!t || t.id !== job.id) return "cancelled";
  let left = Math.min(MAX_WAIT_MS, Math.max(0, t.until - ctx.turn.now()));
  while (left > 0) {
    const step = Math.min(QUIET_STEP_MS, left);
    await ctx.turn.sleep(step);
    left -= step;
    const still = await readTimer(store, job.connectionId, ctx.turn.now());
    if (!still || still.id !== job.id) return "cancelled";
  }
  if (!(await store.getCall(job.connectionId))) return "gone";
  if (t.until > ctx.turn.now() + 500) {
    // Longer than one run may wait: hand over to a fresh run.
    await ctx.startJob(job);
    return "chained";
  }
  // Only the run that owns the timer may end it.
  const mine = await readTimer(store, job.connectionId, ctx.turn.now());
  if (!mine || mine.id !== job.id) return "cancelled";
  await store.takeRecord(timerKey(job.connectionId), Math.floor(ctx.turn.now() / 1000));
  const turnId = ctx.newId();
  if (!(await store.enqueue(job.connectionId, timeUpNote(t.seconds), turnId))) return "gone";
  const outcome = await runTurn(ctx.turn, job.connectionId, turnId);
  ctx.turn.log("timer_up", { connectionId: job.connectionId, seconds: t.seconds, outcome });
  if (outcome === "answered") await watchAfterReply(ctx, job.connectionId, turnId);
  return "time-up";
}

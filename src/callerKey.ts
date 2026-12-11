import { createHmac } from "node:crypto";

/**
 * Turns a phone number (or a browser caller's identity) into a key, so the
 * table never holds the number itself. The same number always gives the same
 * key, which is how a photo texted from it finds the live call.
 */
export function callerKey(secret: string, from: string): string {
  const normalised = from.trim().toLowerCase().replace(/[\s()-]/g, "");
  return createHmac("sha256", secret).update(normalised, "utf8").digest("hex");
}

/** Day bucket (UTC) for daily limits, e.g. "2027-01-20". */
export function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Seconds since the epoch at which a daily counter may be deleted. */
export function endOfDayPlus(now: number, extraSeconds = 3600): number {
  const d = new Date(now);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.floor(end / 1000) + extraSeconds;
}

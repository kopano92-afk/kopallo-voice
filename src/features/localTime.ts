/**
 * Turning the day and time a learner says into an exact moment, and back
 * into words, in the learner's own time zone.
 */

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
}

export function partsIn(ms: number, zone: string): Parts {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "long",
    hourCycle: "h23",
  });
  const get = (type: string) => f.formatToParts(new Date(ms)).find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: get("weekday"),
  };
}

function offsetMs(ms: number, zone: string): number {
  const p = partsIn(ms, zone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(ms / 60_000) * 60_000;
}

/**
 * The moment a wall-clock date and time ("2027-01-20", "16:30") happens in
 * `zone`. Null when the text is not a real date or time.
 */
export function localToMs(date: string, time: string, zone: string): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const t = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!d || !t) return null;
  const [y, mo, da, h, mi] = [Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return null;
  const naive = Date.UTC(y, mo - 1, da, h, mi);
  const check = new Date(naive);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== da) return null;
  // Two passes settle the offset near a daylight-saving change.
  let guess = naive - offsetMs(naive, zone);
  guess = naive - offsetMs(guess, zone);
  const back = partsIn(guess, zone);
  if (back.hour !== h || back.minute !== mi) return null; // a time skipped by a clock change
  return guess;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Friday 12 December at 16:00". */
export function sayWhen(ms: number, zone: string): string {
  const p = partsIn(ms, zone);
  return `${p.weekday} ${p.day} ${MONTHS[p.month - 1]} at ${pad(p.hour)}:${pad(p.minute)}`;
}

/** "Friday 12 December 2026, 04:43", for the tutor and the text reader to work from. */
export function nowWords(ms: number, zone: string): string {
  const p = partsIn(ms, zone);
  return `${p.weekday} ${p.day} ${MONTHS[p.month - 1]} ${p.year}, ${pad(p.hour)}:${pad(p.minute)} (${p.year}-${pad(p.month)}-${pad(p.day)})`;
}

/** A short zone name such as "SAST" or "EST". */
export function zoneName(ms: number, zone: string): string {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" });
  return f.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? zone;
}

export function hourIn(ms: number, zone: string): { hour: number; minute: number } {
  const p = partsIn(ms, zone);
  return { hour: p.hour, minute: p.minute };
}

/** The learner's calendar day as YYYY-MM-DD. */
export function dateIn(ms: number, zone: string): string {
  const p = partsIn(ms, zone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Whole calendar days from one YYYY-MM-DD to another (negative if `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  const ms = (d: string) => {
    const [y, m, day] = d.split("-").map(Number);
    return Date.UTC(y, m - 1, day);
  };
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

/** ["Thursday", "14 January"] for a YYYY-MM-DD day. */
export function sayDay(day: string): [string, string] {
  const [y, m, d] = day.split("-").map(Number);
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long" }).format(new Date(Date.UTC(y, m - 1, d)));
  return [weekday, `${d} ${MONTHS[m - 1]}`];
}

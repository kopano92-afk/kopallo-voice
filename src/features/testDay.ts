import { MAX_TEST_DAYS_AHEAD } from "./studyPack";
import { daysBetween } from "./localTime";

/**
 * "I have a maths test next Tuesday": the learner has a test coming.
 *
 * Live test 6 (Dec 2026) said exactly that, and the AI never offered the
 * study pack: the tool wasn't offered on that turn, and the AI then said it
 * couldn't send a link. So the offer is made in code (flow.ts), and the
 * date is worked out here from the learner's words and their calendar day.
 */

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const NUMBER_WORDS: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

export interface TestAsk {
  /** The test's day, YYYY-MM-DD in the learner's calendar, or null when they gave no day ("next week"). */
  date: string | null;
  /** The subject when they named one, like "maths". */
  subject: string | null;
}

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[.,!]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

function weekdayOf(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// "I'm writing maths tomorrow" is how South African learners say they have a test or exam.
const HAS_TEST = /\b(?:test|tests|exam|exams|assessment|quiz)\b|\b(?:(?:i'm|i am|we're|we are|i'll be|we'll be) writing|(?:i|we) write) (?:maths?|mathematics|paper (?:one|two|1|2)|p[12]|calculus|algebra|trig|trigonometry|geometry|statistics|probability|functions)\b/;
const MINE = /\b(?:i have|i've got|i got|i've|i'm writing|i am writing|i'm doing|i write|we have|we've got|we're writing|we are writing|we write|i'll be writing|we'll be writing|there's|there is|my|our)\b|^(?:a |the |my )?(?:maths? |class )?(?:test|exam) (?:is )?(?:on |next |this |tomorrow)/;
const NOT_A_TEST_ASK = /\?|\btest me\b|\bquiz me\b|\b(?:went|was|wrote|did|failed|passed|got back)\b/;
// With no day said, only a plain "I have a test" counts (live test 6: "I have a maths test, calculus"),
// never a line about marks or results.
const COMING_NO_DAY = /\b(?:i have|i've got|i'm writing|i am writing|we have|we've got|we're writing|we are writing|there's|there is) (?:a |an |my |our )?(?:\w+ ){0,3}(?:test|exam|assessment)\b/;
const RESULTS = /\b(?:results?|marks?|scored?|percent|out of|report)\b|%|\bgot \d/;

/** The day in their words, from `today` (YYYY-MM-DD). Undefined when no day was said. */
function dayIn(line: string, today: string): string | null | undefined {
  if (/\bday after tomorrow\b/.test(line)) return addDays(today, 2);
  if (/\btomorrow\b/.test(line)) return addDays(today, 1);
  const inDays = /\bin (\d{1,2}|[a-z]+) days?\b/.exec(line);
  if (inDays) {
    const n = /^\d+$/.test(inDays[1]) ? Number(inDays[1]) : NUMBER_WORDS[inDays[1]];
    if (n) return addDays(today, n);
  }
  if (/\bin a week\b|\bin one week\b/.test(line)) return addDays(today, 7);
  for (let w = 0; w < 7; w++) {
    if (!new RegExp(`\\b${WEEKDAYS[w]}\\b`).test(line)) continue;
    let ahead = (w - weekdayOf(today) + 7) % 7;
    if (ahead === 0) ahead = 7;
    // "Tuesday next week" is in the week after this one.
    if (new RegExp(`\\b${WEEKDAYS[w]} next week\\b`).test(line) && ahead < 7 && w > weekdayOf(today)) ahead += 7;
    return addDays(today, ahead);
  }
  const dated = /\b(?:on )?(?:the )?(\d{1,2})(?:st|nd|rd|th)?(?: of)? ?([a-z]+)?\b/.exec(line.replace(/\b(?:grade|gr) \d{1,2}\b/g, " "));
  if (dated && /\b(?:on|the)\b/.test(line)) {
    const n = Number(dated[1]);
    const month = dated[2] ? MONTHS.findIndex((m) => m.startsWith(dated[2]) && dated[2].length >= 3) : -1;
    if (n >= 1 && n <= 31 && (month >= 0 || /\d(?:st|nd|rd|th)\b/.test(line))) {
      const [y, m] = today.split("-").map(Number);
      for (let add = 0; add < 13; add++) {
        const mon = month >= 0 ? month : (m - 1 + add) % 12;
        const year = month >= 0 ? y + (add > 0 ? 1 : 0) : y + Math.floor((m - 1 + add) / 12);
        const t = new Date(Date.UTC(year, mon, n));
        if (t.getUTCMonth() !== mon) continue;
        const day = t.toISOString().slice(0, 10);
        if (daysBetween(today, day) >= 1) return day;
        if (month >= 0 && add >= 1) break;
      }
    }
  }
  if (/\bnext week\b|\bsoon\b|\bcoming up\b|\bthis week\b/.test(line)) return null;
  return undefined;
}

/** Reads "I have a maths test next Tuesday". Null when the line isn't about a test coming up. */
export function readTestAsk(text: string, today: string): TestAsk | null {
  const line = plain(text);
  if (!line || line.split(" ").length > 25 || !HAS_TEST.test(line) || !MINE.test(line) || NOT_A_TEST_ASK.test(line)) return null;
  let day = dayIn(line, today);
  if (day === undefined) {
    if (!COMING_NO_DAY.test(line) || RESULTS.test(line)) return null;
    day = null;
  }
  if (day !== null) {
    const ahead = daysBetween(today, day);
    if (ahead < 1 || ahead > MAX_TEST_DAYS_AHEAD) return null;
  }
  const subject = /\b(?:maths?|mathematics|calculus|algebra|trig|trigonometry|geometry)\b/.test(line)
    ? "maths"
    : /\b(?:physics|physical sciences?|science)\b/.test(line)
      ? "science"
      : /\baccounting\b/.test(line)
        ? "accounting"
        : null;
  return { date: day, subject };
}

/**
 * A day said on its own, as an answer to "which day is the test?":
 * "Tuesday", "next Friday", "tomorrow", "the 25th", "in 5 days".
 * Returns the day (YYYY-MM-DD), null when they said they don't know or
 * gave no exact day ("next week", "not sure"), or undefined when the line
 * says nothing about a day.
 */
export function readTestDay(text: string, today: string): string | null | undefined {
  const line = plain(text);
  if (!line) return undefined;
  const day = dayIn(line, today) ?? dayIn(`the ${line}`, today);
  if (day) {
    const ahead = daysBetween(today, day);
    return ahead >= 1 && ahead <= MAX_TEST_DAYS_AHEAD ? day : undefined;
  }
  if (day === null || /\b(?:don'?t know|not sure|no idea|no date|not yet|i forgot|unsure|haven'?t been told)\b/.test(line)) return null;
  return undefined;
}

/** The test's day as said aloud: "tomorrow", "on Tuesday", "on Tuesday the 29th". */
export function sayTestDay(today: string, day: string | null): string {
  if (!day) return "";
  const ahead = daysBetween(today, day);
  if (ahead === 1) return " tomorrow";
  const name = WEEKDAYS[weekdayOf(day)].replace(/^./, (c) => c.toUpperCase());
  if (ahead < 7) return ` on ${name}`;
  const n = Number(day.slice(8));
  const th = n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th";
  return ` on ${name} the ${n}${th}`;
}

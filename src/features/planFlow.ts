import { calculusKindIn } from "./calculus";

/**
 * The study plan's questions, read in code.
 *
 * Live test 7 (Dec 2026): Kopallo offered the study plan, the learner said
 * yes, and no plan came. The yes went to the AI with a note asking it to
 * collect the test day, the topics and a time, then call the recap tool with
 * eight fields. It re-asked for things the learner had already said and
 * never called the tool. Now each answer is read here, one short question
 * at a time, and the plan is made by code (flow.ts) as soon as the answers
 * are in. A short answer like "Tuesday", "calculus" or "5 pm" fills its slot.
 */

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[.,!;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Topic words a learner says, and the name the plan uses for each. Longest first. */
const TOPIC_WORDS: [RegExp, string][] = [
  [/\bfirst principles?\b/, "first principles"],
  [/\b(?:turning|stationary) points?\b/, "turning points"],
  [/\bcubic (?:functions?|graphs?)?\b|\bcubics\b/, "cubic functions"],
  [/\boptimi[sz](?:ation|ing|e)\b/, "optimisation"],
  [/\btangents?\b/, "tangents"],
  [/\bderivatives?\b|\bdifferentiat\w*\b/, "derivatives"],
  [/\bcalculus\b/, "calculus"],
  [/\btrig(?:onometry)?\b/, "trigonometry"],
  [/\banalytical geometry\b|\banalytic geometry\b/, "analytical geometry"],
  [/\beuclidean geometry\b/, "euclidean geometry"],
  [/\bgeometry\b/, "geometry"],
  [/\bfactori[sz]\w*\b/, "factorising"],
  [/\bquadratics?\b/, "quadratic equations"],
  [/\binequalit(?:y|ies)\b/, "inequalities"],
  [/\bexponents?\b|\bexponential\w*\b/, "exponents"],
  [/\blog(?:arithm)?s?\b/, "logarithms"],
  [/\bsequences?\b|\bseries\b|\barithmetic\b|\bgeometric\b/, "sequences and series"],
  [/\bfinance\b|\binterest\b|\bannuit\w*\b/, "finance"],
  [/\bprobability\b/, "probability"],
  [/\bstatistics\b|\bstats\b/, "statistics"],
  [/\bfunctions?\b|\bgraphs?\b|\bhyperbola\w*\b|\bparabola\w*\b/, "functions and graphs"],
  [/\balgebra\b/, "algebra"],
  [/\b(?:linear )?equations?\b|\bsolv(?:e|ing) for x\b/, "equations"],
  [/\bsurds?\b/, "surds"],
  [/\bmeasurement\b|\barea\b|\bvolume\b/, "measurement"],
];

/** Topics named in the line, in the plan's words, at most 4. */
export function topicsIn(text: string): string[] {
  let line = plain(text);
  const out: string[] = [];
  for (const [re, name] of TOPIC_WORDS) {
    if (out.length >= 4) break;
    if (re.test(line)) {
      out.push(name);
      line = line.replace(new RegExp(re.source, "g"), " ");
    }
  }
  // "Calculus" with a calculus part named is the part only.
  if (out.includes("calculus") && out.some((t) => calculusKindIn(t) !== null && t !== "calculus")) return out.filter((t) => t !== "calculus");
  return out;
}

const NOT_A_TOPIC = /\?|\b(?:what|why|how|who|can you|could you|i don'?t|wait|repeat|again|sorry|pardon)\b/;
const SKIP_WORDS = /^(?:yes|yeah|yep|ok|okay|sure|no|nah|it'?s|its|the|on|a|an|my|test|is|about|in|covers?|for|and|mostly|just|maths?|mathematics)$/;

/**
 * A short answer to "which topics?" that names no known topic word, taken
 * as the topic in the learner's words ("transformations", "all of term 3").
 * Null for a question, a long line or nothing left.
 */
export function topicFromShortAnswer(text: string): string | null {
  const line = plain(text);
  if (!line || NOT_A_TOPIC.test(line) || line.split(" ").length > 6) return null;
  const words = line.split(" ").filter((w) => !SKIP_WORDS.test(w));
  const topic = words.join(" ").replace(/[^a-z0-9 '-]/g, "").trim();
  if (topic.length < 3 || topic.length > 40) return null;
  if (/^(?:everything|all|all of it|the whole (?:term|thing)|whole term)$/.test(topic)) return "everything for the term";
  return topic;
}

const HOUR_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

export interface DailyTime {
  /** HH:MM, their time. */
  time: string;
  /** True when the learner's time was outside the hours Kopallo texts, so it was moved. */
  moved: boolean;
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Reads a time of day: "5 pm", "17:00", "half past four", "six", "in the
 * evening". A bare hour from 1 to 8 is taken as afternoon or evening, since
 * learners study after school. Kept within first..last (their time).
 * Null when no time was said.
 */
export function readDailyTime(text: string, first: number, last: number): DailyTime | null {
  const line = plain(text).replace(/\bo'?clock\b/g, " ").replace(/\s+/g, " ").trim();
  if (!line) return null;
  let hour: number | null = null;
  let minute = 0;
  let half: "am" | "pm" | null = /\b(?:pm|p m|evening|tonight|night|afternoon)\b/.test(line) ? "pm" : /\b(?:am|a m|morning)\b/.test(line) ? "am" : null;
  const clock = /\b(\d{1,2})(?::|h|\s)(\d{2})\b/.exec(line);
  const bare = /\b(\d{1,2})\s*(?:pm|am|p m|a m)?\b/.exec(line);
  const past = /\b(half|quarter) past (\d{1,2}|[a-z]+)\b/.exec(line);
  const word = new RegExp(`\\b(${Object.keys(HOUR_WORDS).join("|")})\\b`).exec(line);
  if (clock) {
    hour = Number(clock[1]);
    minute = Number(clock[2]);
  } else if (past) {
    const h = /^\d+$/.test(past[2]) ? Number(past[2]) : HOUR_WORDS[past[2]];
    if (h) {
      hour = h;
      minute = past[1] === "half" ? 30 : 15;
    }
  } else if (bare) {
    hour = Number(bare[1]);
  } else if (word) {
    hour = HOUR_WORDS[word[1]];
  } else if (half === "pm") {
    hour = /\bafternoon\b/.test(line) ? 15 : 18;
    half = null;
  } else if (half === "am") {
    hour = first;
    half = null;
  }
  if (hour === null || hour > 23 || minute > 59) return null;
  if (half === "pm" && hour < 12) hour += 12;
  else if (half === "am" && hour === 12) hour = 0;
  else if (half === null && hour >= 1 && hour <= 8) hour += 12;
  let moved = false;
  if (hour < first) {
    hour = first;
    minute = 0;
    moved = true;
  } else if (hour > last || (hour === last && minute > 0)) {
    hour = last;
    minute = 0;
    moved = true;
  }
  return { time: `${pad(hour)}:${pad(minute)}`, moved };
}

/** "17:00" said aloud: "5 pm", "4:30 pm". */
export function sayClock(time: string): string {
  const [h, m] = time.split(":").map(Number);
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${twelve}${m ? `:${pad(m)}` : ""} ${h < 12 ? "am" : "pm"}`;
}

/** Topics said as a list: "calculus", "calculus and trigonometry", "a, b and c". */
export function sayTopics(topics: string[]): string {
  if (topics.length <= 1) return topics[0] ?? "";
  return `${topics.slice(0, -1).join(", ")} and ${topics[topics.length - 1]}`;
}

/** The question for whatever the plan still needs. `ack` is said first, like "Tuesday, got it." */
export function slotQuestion(needDay: boolean, needTopics: boolean): string {
  if (needDay && needTopics) return "Which day is the test, and what topics does it cover?";
  if (needDay) return "Which day is the test?";
  return "What topics does it cover?";
}

export const TIME_QUESTION = "Want a short reminder text each day before the test? If so, what time suits you?";

/** Lines that only say "go on" or "I'm not sure": the plan moves on with what it has. */
export function wantsToMoveOn(text: string): boolean {
  const line = plain(text);
  return /\b(?:don'?t know|not sure|no idea|whatever|anything|you choose|you pick|skip|doesn'?t matter|any time|anytime)\b/.test(line);
}

/** "No", "stop", "never mind": the learner doesn't want the plan after all. */
export function cancelsPlan(text: string): boolean {
  const line = plain(text);
  return /^(?:never ?mind|forget it|cancel|stop|no thanks|no thank you|actually no|i don'?t want (?:it|a plan|the plan))\b/.test(line);
}

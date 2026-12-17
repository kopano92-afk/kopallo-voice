import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import type { AppContext } from "../context";
import type { CallState } from "../store/types";
import type { CallbackDeps } from "./callbacks";
import { textToken } from "../twilio/messages";
import { buildUserText } from "../tutor/turn";
import { unseal } from "../crypto/seal";
import { isGoodbye } from "./goodbye";
import { bookCheckBack, MAX_CHECK_BACK_MINUTES, MIN_CHECK_BACK_MINUTES } from "./checkBack";
import { MAX_TIMER_SECONDS, MIN_TIMER_SECONDS, sayLength, setTimer } from "./timer";
import {
  checkSet,
  countPracticeText,
  FRESH_SET_MS,
  lastDigits,
  markingList,
  MAX_SET,
  minutesFor,
  optedOut,
  questionList,
  questionsText,
  READ_ALOUD_MAX,
  readSet,
  saveSet,
  type PracticeSet,
} from "./practice";
import type { PracticeItem } from "./studyPack";
import { callbacksOn, lineFor, reachable } from "./reach";
import { readLanguage } from "./languageSwitch";
import { smsFailure } from "../twilio/sms";
import { CALCULUS_NAMES, calculusKindIn, makeCalculus, type CalculusKind } from "./calculus";
import { readTestAsk, sayTestDay, type TestAsk } from "./testDay";
import { todayFor } from "./studyPack";
import { daysBetween } from "./localTime";

/**
 * The parts of a call that must work even when every AI is busy.
 *
 * Live test 3 (Dec 2026) showed that when the free AI tiers refuse a turn,
 * everything the AI decides also stops: "bye" didn't hang up, "give me time
 * to work on it" didn't offer a call-back, and a request for ten questions
 * was read aloud without offering to text them. So these are decided here,
 * in code, before the AI is asked anything:
 *
 *   - goodbye: a fixed, warm line in the call's language, then Kopallo
 *     hangs up (no AI call at all);
 *   - "give me 5 minutes" / "let me work on these": Kopallo offers to hang up
 *     and call back to check the answers, or keeps the line open with a
 *     quiet timer when it can't call back. "Call me back in 5 minutes" books
 *     it straight away. The learner's yes or no is read here too;
 *   - "give me 10 questions on solving for x": for the topics Kopallo can
 *     make itself (linear equations, factorising, quadratic equations, and
 *     calculus: derivatives, first principles, tangents, turning points,
 *     optimisation) it
 *     makes and checks the questions, then asks whether to text them to the
 *     number they're on or read them out. Other topics go to the AI with a
 *     strict note to use the practice tool.
 *
 * English lines are spoken from here. In an isiZulu or Afrikaans call, a
 * line Kopallo can't say well in that language goes to the AI as a note,
 * but the action (booking, texting, the offer the learner answers) is still
 * done here, so "yebo" works the same way.
 */

export type FlowLang = "en" | "af" | "zu";

export type FlowResult =
  /** Nothing for the flows: the AI answers as usual. */
  | { kind: "none" }
  /** A fixed line was spoken. `then` says what the handler does next. */
  | { kind: "spoken"; then: "goodbye" | "checkback" | "watch" }
  /** The learner moved on before the line was said, or the call ended: do nothing more. */
  | { kind: "stopped" }
  /** The AI answers, with this note (the action was already done). */
  | { kind: "note"; note: string };

/** What Kopallo offered on this call and is waiting for a yes or no to. */
export interface Offer {
  kind: "checkback" | "text" | "pack";
  minutes: number;
  /** For a study pack: the test's day (YYYY-MM-DD), or "" when they gave none. */
  date?: string;
  /** How many unclear answers it has had. It's asked about once more, then dropped. */
  unclear?: number;
}

export const offerKey = (connectionId: string) => `offer#${connectionId}`;
/** An offer is only answered within this many seconds. */
export const OFFER_SECONDS = 10 * 60;

const HEAD = "(Kopallo note, not said by the learner:";

// ---- Fixed lines ------------------------------------------------------------

const minutesWord = (n: number, lang: FlowLang) =>
  lang === "zu" ? `emizuzwini engu-${n}` : lang === "af" ? `${n} minute` : `${n} minute${n === 1 ? "" : "s"}`;

export const GOODBYE_LINES: Record<FlowLang, string> = {
  en: "Okay, bye for now! Well done today, and call me any time.",
  af: "Goed, totsiens! Jy het mooi gewerk vandag. Bel my enige tyd.",
  zu: "Kulungile, sala kahle! Wenze kahle namuhla. Ungangishayela noma nini.",
};

export function checkBackLine(lang: FlowLang, minutes: number): string {
  if (lang === "zu") return `Kulungile. Ngizovala manje, bese ngikushayela futhi ${minutesWord(minutes, lang)} ukuze ngihlole izimpendulo zakho. Ngikufisela inhlanhla!`;
  if (lang === "af") return `Reg so. Ek lui nou af en bel jou oor ${minutesWord(minutes, lang)} terug om jou antwoorde na te gaan. Sterkte!`;
  return `Okay, I'll hang up now and call you back in ${minutesWord(minutes, lang)} to check your answers. Good luck!`;
}

export function timerLine(lang: FlowLang, seconds: number, capped: boolean): string {
  const m = Math.round(seconds / 60);
  if (lang === "zu") return `Kulungile, thatha imizuzu engu-${m}. Ngizothula ngikulindile. Khuluma nje uma usulungile.`;
  if (lang === "af") return `Reg so, vat ${m} minute. Ek bly stil op die lyn. Praat net as jy gereed is.`;
  const cap = capped ? " That's the longest I can wait on the line." : "";
  return `Sure, take ${sayLength(seconds)}.${cap} I'll stay on the line quietly. Just start talking when you're ready.`;
}

export function checkBackOfferLine(minutes: number): string {
  return `Sure. Want me to hang up and call you back in ${minutesWord(minutes, "en")} to check your answers? It saves call time.`;
}

const LANG_NAME: Record<FlowLang, string> = { en: "English", af: "Afrikaans", zu: "isiZulu" };

// ---- Reading what the learner said ------------------------------------------

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[.,!]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, "twenty five": 25, "twenty-five": 25, thirty: 30, "a couple": 2, "a couple of": 2, "a few": 3, couple: 2, few: 3,
};

function numberOf(word: string): number | null {
  if (/^\d{1,3}$/.test(word)) return Number(word);
  return NUMBER_WORDS[word] ?? null;
}

/** Lines about the maths itself, or a callback for later, are never a request for time. */
const NOT_TIME = /\?|\b(?:how|what|why|explain|tomorrow|tonight|later today|o'?clock|remind)\b|\bat \d/;
const TIME_ASK = /\b(?:give me|let me|i need|i'?ll need|can i (?:have|get)|call me back|ring me back|phone me back|hang up and call|gee my|ngipha|ngiphe)\b/;
const AMOUNT = /\b(\d{1,3}|a couple(?: of)?|a few|twenty[- ]five|[a-z]+)\s+(minutes?|mins?|seconds?|secs?|imizuzu|minute)\b/;
const ZULU_AMOUNT = /\bimizuzu (?:engu-?)?(\d{1,2})\b/;
const WORK_WORDS = /\b(?:time|work (?:on|it|them|this|that|these|out)|try (?:it|them|this|that|these)|do (?:it|them|this|these)|figure|solve (?:it|them|this|these)|write)\b/;

export interface TimeAsk {
  /** How long they asked for, in seconds, or null when they gave no length. */
  seconds: number | null;
  /** They asked to be called back ("call me back in 5 minutes"). */
  callBack: boolean;
  /** Only "let me think": a short pause on the line. */
  justThinking: boolean;
}

/** "Give me 5 minutes", "let me work on these", "call me back in ten minutes". Null when the line isn't one. */
export function readTimeAsk(text: string): TimeAsk | null {
  const line = plain(text);
  if (!line || line.split(" ").length > 16 || NOT_TIME.test(line) || !TIME_ASK.test(line)) return null;
  const callBack = /\b(?:call|ring|phone) me back\b|\bhang up and call\b/.test(line);
  let seconds: number | null = null;
  const z = ZULU_AMOUNT.exec(line);
  if (z) seconds = Number(z[1]) * 60;
  const m = z ? null : AMOUNT.exec(line);
  if (m) {
    const n = numberOf(m[1]);
    if (n === null) return null;
    seconds = /^sec/.test(m[2]) ? n : n * 60;
  } else if (!z && /\bhalf an hour\b/.test(line)) {
    seconds = 30 * 60;
  }
  if (seconds === null && !callBack && !WORK_WORDS.test(line) && !/\blet me think\b/.test(line)) return null;
  const justThinking = seconds === null && !callBack && /\blet me think\b/.test(line) && !WORK_WORDS.test(line);
  return { seconds, callBack, justThinking };
}

/** Topics Kopallo makes questions for itself, without the AI. */
export type BuiltInTopic = "linear" | "factorise" | "quadratic" | CalculusKind;

const PRACTICE_ASK =
  /\b(?:give|send|make|want|need|get|have|do|set|write)\b.*\b(?:questions?|practice|exercises?|problems|sums)\b|\b(?:test|quiz) me\b|\bpractice (?:questions?|problems)\b/;

export interface PracticeAsk {
  count: number;
  topic: BuiltInTopic | null;
}

export function readPracticeAsk(text: string): PracticeAsk | null {
  const line = plain(text);
  if (!line || line.split(" ").length > 30 || !PRACTICE_ASK.test(line)) return null;
  // "How do I do question 3?" is about one question, not a request for practice.
  if (/\bquestion \d\b|\bnumber \d\b/.test(line) && !/\bquestions\b/.test(line)) return null;
  // The number just before "questions" (or one word before it: "10 more questions", "five practice questions").
  const words = line.split(" ");
  let asked: number | null = null;
  for (let i = 0; i < words.length && asked === null; i++) {
    if (!/^(?:questions|exercises|problems|sums)$/.test(words[i])) continue;
    for (let back = 1; back <= 3 && asked === null; back++) {
      const w = words[i - back] ?? "";
      const two = `${words[i - back - 1] ?? ""} ${w}`;
      asked = numberOf(w) ?? (NUMBER_WORDS[two] !== undefined ? NUMBER_WORDS[two] : null);
      if (w === "a" || w === "an") asked = null;
    }
  }
  const count = Math.min(MAX_SET, Math.max(1, asked ?? (/\bquestion\b/.test(line) && !/\bquestions\b/.test(line) ? 1 : 5)));
  const calculus = calculusKindIn(line);
  const topic: BuiltInTopic | null = calculus
    ? calculus
    : /\bfactori[sz]|\bfactors?\b/.test(line)
    ? "factorise"
    : /\bquadratic/.test(line)
      ? "quadratic"
      : /\bsolve for x\b|\bsolving for x\b|\blinear\b|\bequations?\b|\bfor x\b/.test(line)
        ? "linear"
        : null;
  return { count, topic };
}

const YES = /^(?:yes|yeah|yep|yup|ya|ja|ok|okay|sure|please|go ahead|do it|alright|all right|fine|cool|sharp|yebo|ee|kulungile|ewe|asseblief|reg|goed|text|send|sms|hang up)\b/;
const NO = /^(?:no|nah|nope|not now|nee|cha|hayi|hhayi|aowa|nnyaa|read|stay|don'?t|rather not)\b/;

/** A short yes or no to an offer. "Read them out" counts as no to texting. */
export function yesOrNo(text: string): "yes" | "no" | null {
  const line = plain(text).replace(/^(?:uh|um|umm|oh|ah|eh|hmm)\s+/, "");
  if (!line || line.includes("?") || line.split(" ").length > 8) return null;
  if (NO.test(line) || /\bread (?:them|it)\b|\bout loud\b|\baloud\b/.test(line)) return "no";
  if (YES.test(line)) return "yes";
  return null;
}

/** Only a sound, like "um" or "hmm": not an answer to anything yet. */
export function isFiller(text: string): boolean {
  const line = plain(text).replace(/\?/g, "").trim();
  return line === "" || /^(?:(?:uh|um+|erm|er|oh|ah|eh|hm+|mm+|mhm|uhm|well|so|okay so|let me see|wait)\s*)+$/.test(line);
}

const TEXT_WORD = /\b(?:text|texts|texted|sms|send|sent|message|whatsapp|my phone|to my number|to this number)\b/;
const NOT_TEXT = /\b(?:don'?t|do not|dont|no need to|not|rather not|never)\s+(?:\w+\s+){0,2}(?:text|sms|send|message)\b|\bno (?:text|sms)\b/;
const READ_OUT = /\bread (?:them|it|those|the questions)?\s*(?:out|aloud|to me)\b|\bread them\b|\bout loud\b|\baloud\b|\bsay them\b|\btell me (?:them|the questions)\b|\bfunda\b|\bfundela\b|\blees (?:hulle|dit)\b/;

/**
 * The learner's answer to "text them or read them out?". Wider than a plain
 * yes or no: "can you text them to my phone?", "please send them" and "SMS"
 * mean text; "read them out" means read. Null when it isn't clear.
 */
export function textOrRead(text: string): "yes" | "no" | null {
  const line = plain(text).replace(/^(?:uh|um|umm|oh|ah|eh|hmm)\s+/, "");
  if (!line || line.split(" ").length > 20) return null;
  if (NOT_TEXT.test(line)) return "no";
  if (READ_OUT.test(line) && !TEXT_WORD.test(line.replace(READ_OUT, " "))) return "no";
  if (TEXT_WORD.test(line)) return "yes";
  if (/\bread\b/.test(line)) return "no";
  return yesOrNo(line.replace(/\?/g, " ").trim());
}

/** Which language a goodbye phrase is in, when it says. */
function goodbyeLang(text: string): FlowLang | null {
  const line = plain(text);
  if (/\b(?:sala(?:ni)? kahle|hamba kahle|(?:so|si|sizo)?bonana)\b/.test(line)) return "zu";
  if (/\b(?:totsiens|baai|tot siens|tot later)\b/.test(line)) return "af";
  return null;
}

// ---- Making questions --------------------------------------------------------

/** A random whole number from lo to hi, never 0 unless lo and hi are 0. */
function pick(rand: () => number, lo: number, hi: number, notZero = true): number {
  for (;;) {
    const n = lo + Math.floor(rand() * (hi - lo + 1));
    if (!notZero || n !== 0) return n;
  }
}

const signed = (n: number) => (n < 0 ? `- ${-n}` : `+ ${n}`);
const coef = (a: number) => (a === 1 ? "" : a === -1 ? "-" : String(a));

function linear(rand: () => number): PracticeItem {
  const x = pick(rand, -6, 9);
  const a = pick(rand, -5, 6);
  const b = pick(rand, -12, 12);
  if (rand() < 0.3) {
    // a(x + b) = c
    const k = pick(rand, 2, 5);
    const c = k * (x + b);
    return { question: `Solve ${k}(x ${signed(b)}) = ${c}`, answer: `x = ${x}` };
  }
  return { question: `Solve ${coef(a)}x ${signed(b)} = ${a * x + b}`, answer: `x = ${x}` };
}

function factorPair(rand: () => number): [number, number] {
  return [pick(rand, -7, 7), pick(rand, -7, 7)];
}

function trinomial(p: number, q: number): string {
  const b = p + q;
  const c = p * q;
  const mid = b === 0 ? "" : ` ${b < 0 ? "-" : "+"} ${Math.abs(b) === 1 ? "" : Math.abs(b)}x`;
  return `x^2${mid} ${signed(c)}`;
}

function factorise(rand: () => number): PracticeItem {
  const [p, q] = factorPair(rand);
  return { question: `Factorise ${trinomial(p, q)}`, answer: `(x ${signed(p)})(x ${signed(q)})` };
}

function quadratic(rand: () => number): PracticeItem {
  const [p, q] = factorPair(rand);
  const [r1, r2] = [-p, -q].sort((m, n) => m - n);
  return { question: `Solve ${trinomial(p, q)} = 0`, answer: r1 === r2 ? `x = ${r1}` : `x = ${r1} or x = ${r2}` };
}

export const TOPIC_NAMES: Record<BuiltInTopic, string> = {
  linear: "solving for x",
  factorise: "factorising",
  quadratic: "quadratic equations",
  ...CALCULUS_NAMES,
};

const isCalculus = (t: BuiltInTopic): t is CalculusKind => t in CALCULUS_NAMES;

/** `count` different questions on `topic`, each checked by the maths checker. */
export function makeQuestions(topic: BuiltInTopic, count: number, rand: () => number = Math.random): PracticeItem[] {
  if (isCalculus(topic)) return makeCalculus(topic, count, "standard", rand);
  const make = topic === "linear" ? linear : topic === "factorise" ? factorise : quadratic;
  const seen = new Set<string>();
  const out: PracticeItem[] = [];
  for (let tries = 0; out.length < count && tries < count * 20; tries++) {
    const item = make(rand);
    if (seen.has(item.question)) continue;
    seen.add(item.question);
    if (checkSet([item]).kept.length === 1) out.push(item);
  }
  return out;
}

// ---- Doing things --------------------------------------------------------------

function callbackDeps(ctx: AppContext): CallbackDeps {
  return {
    cfg: ctx.cfg,
    store: ctx.store,
    ports: ctx.ports,
    now: () => ctx.turn.now(),
    newId: () => ctx.newId(),
    log: (e, d) => ctx.turn.log(e, d),
    send: (id, m) => ctx.turn.send(id, m),
    startJob: (job) => ctx.startJob(job),
  };
}

interface Reach {
  learner: string | null;
  canCallBack: boolean;
  canText: boolean;
  owner: string;
}

function reachOf(ctx: AppContext, connectionId: string, call: CallState): Reach {
  const { cfg } = ctx;
  const learner = call.learnerSealed ? unseal(cfg.callerHashSecret, call.learnerSealed) : null;
  const onPhone = call.line !== null && Boolean(call.callerKey);
  return {
    learner,
    canCallBack: Boolean(learner && onPhone && callbacksOn(cfg) && reachable(learner, cfg.callbackCountries) && cfg.callbackLines.includes(lineFor(cfg, call.line))),
    canText: Boolean(cfg.recapFrom && learner && onPhone && reachable(learner, cfg.recapCountries)),
    owner: onPhone && call.callerKey ? call.callerKey : `call#${connectionId}`,
  };
}

const SPEAK_WAIT_MS = 250;
const SPEAK_WAIT_LIMIT_MS = 8_000;

/**
 * Says one fixed line as this turn's reply, with no AI: takes the call's
 * lock, sends the line, and saves the learner's words and the line in the
 * history, so the AI knows what was said on the next turn.
 */
export async function speakFixed(ctx: AppContext, connectionId: string, turnId: string, line: string): Promise<"spoken" | "superseded" | "gone"> {
  const { store } = ctx;
  const start = ctx.turn.now();
  let state: CallState;
  for (;;) {
    const r = await store.acquire(connectionId, turnId, ctx.turn.now());
    if (r.status === "acquired") {
      state = r.state;
      break;
    }
    if (r.status === "superseded") return "superseded";
    if (r.status === "gone") return "gone";
    if (ctx.turn.now() - start > SPEAK_WAIT_LIMIT_MS) return "superseded";
    await ctx.turn.sleep(SPEAK_WAIT_MS);
  }
  const userText = buildUserText(state);
  if (!(await store.isActive(connectionId, turnId))) {
    // Keep what they said, so the next turn answers it together with their new words.
    await store.release(connectionId, turnId, { carry: userText ? `${HEAD} before you answered, the learner had also said:\n${userText})` : "" });
    return "superseded";
  }
  const sent = await ctx.turn.send(connectionId, textToken(line, true));
  const history: MessageParam[] = [
    ...state.history,
    { role: "user", content: [{ type: "text", text: userText || "(no words)" }] },
    { role: "assistant", content: [{ type: "text", text: line }] },
  ];
  await store.release(connectionId, turnId, { history });
  return sent ? "spoken" : "gone";
}

async function say(ctx: AppContext, connectionId: string, turnId: string, line: string, then: "goodbye" | "checkback" | "watch"): Promise<FlowResult> {
  const r = await speakFixed(ctx, connectionId, turnId, line);
  return r === "spoken" ? { kind: "spoken", then } : { kind: "stopped" };
}

async function putOffer(ctx: AppContext, connectionId: string, offer: Offer): Promise<void> {
  await ctx.store.putRecord(
    offerKey(connectionId),
    { kind: offer.kind, minutes: offer.minutes, unclear: offer.unclear ?? 0, date: offer.date ?? "" },
    Math.floor(ctx.turn.now() / 1000) + OFFER_SECONDS,
  );
}

async function takeOffer(ctx: AppContext, connectionId: string): Promise<Offer | null> {
  const rec = await ctx.store.getRecord(offerKey(connectionId), Math.floor(ctx.turn.now() / 1000));
  if (!rec) return null;
  const kind = rec.kind === "checkback" || rec.kind === "text" || rec.kind === "pack" ? rec.kind : null;
  const minutes = typeof rec.minutes === "number" ? rec.minutes : 0;
  const unclear = typeof rec.unclear === "number" ? rec.unclear : 0;
  const date = typeof rec.date === "string" ? rec.date : "";
  return kind ? { kind, minutes, unclear, date } : null;
}

async function dropOffer(ctx: AppContext, connectionId: string): Promise<void> {
  await ctx.store.takeRecord(offerKey(connectionId), Math.floor(ctx.turn.now() / 1000));
}

async function freshSet(ctx: AppContext, reach: Reach): Promise<PracticeSet | null> {
  const set = await readSet(ctx.store, reach.owner, ctx.turn.now());
  return set && ctx.turn.now() - set.at <= FRESH_SET_MS ? set : null;
}

/** Keeps the line open quietly for `seconds` (capped at the timer's longest). */
async function startTimer(ctx: AppContext, connectionId: string, turnId: string, lang: FlowLang, seconds: number): Promise<FlowResult> {
  const capped = seconds > MAX_TIMER_SECONDS;
  const length = Math.min(MAX_TIMER_SECONDS, Math.max(MIN_TIMER_SECONDS, seconds));
  const t = await setTimer({ ...callbackDeps(ctx), maxCallSeconds: ctx.cfg.maxCallSeconds }, connectionId, length);
  ctx.turn.log("flow_timer", { connectionId, seconds: length, ok: t.ok });
  if (!t.ok) return { kind: "note", note: `${HEAD} the learner wants time to work. Say kindly they can take their time and tell you when they're ready. Then stop talking.)` };
  if (lang !== "en" && length < 120) {
    return { kind: "note", note: `${HEAD} Kopallo started a quiet timer of ${sayLength(length)} so the learner can work. In a few words in ${LANG_NAME[lang]}, say so, then stop talking.)` };
  }
  return say(ctx, connectionId, turnId, timerLine(lang, length, capped), "watch");
}

/** Books the check-back and says so. Falls back to the quiet timer when booking doesn't work. */
async function bookAndSay(ctx: AppContext, connectionId: string, turnId: string, call: CallState, reach: Reach, lang: FlowLang, minutes: number): Promise<FlowResult> {
  const set = await freshSet(ctx, reach);
  const r = await bookCheckBack(callbackDeps(ctx), {
    connectionId,
    callerKey: call.callerKey as string,
    learner: reach.learner as string,
    line: lineFor(ctx.cfg, call.line),
    minutes,
    about: set ? null : "the question they were working on",
    setId: set ? set.id : null,
  });
  ctx.turn.log("flow_check_back", { connectionId, minutes, ok: r.ok, reason: r.ok ? null : r.reason });
  if (!r.ok) return startTimer(ctx, connectionId, turnId, lang, minutes * 60);
  return say(ctx, connectionId, turnId, checkBackLine(lang, minutes), "checkback");
}

async function offerCheckBack(ctx: AppContext, connectionId: string, turnId: string, lang: FlowLang, minutes: number, before = ""): Promise<FlowResult> {
  await putOffer(ctx, connectionId, { kind: "checkback", minutes });
  ctx.turn.log("flow_offer", { connectionId, kind: "checkback", minutes });
  if (lang !== "en") {
    return {
      kind: "note",
      note: `${HEAD} ${before}In one short question in ${LANG_NAME[lang]}, ask whether they'd like you to hang up and call them back in ${minutes} minutes to check their answers, to save call time. Ask nothing else.)`,
    };
  }
  return say(ctx, connectionId, turnId, `${before ? `${before} ` : ""}${checkBackOfferLine(minutes)}`.trim(), "watch");
}

function readAloudNote(set: PracticeSet, why: string, reach: Reach): string {
  const offer = reach.canCallBack
    ? ` Once they've heard them, offer once to hang up and call back in ${minutesFor(set.items.length)} minutes to mark them.`
    : "";
  return `${HEAD} ${why}Kopallo made ${set.items.length} checked question${set.items.length === 1 ? "" : "s"} on ${set.topic}. Read them aloud one at a time, slowly, saying the maths in words, and wait for each answer: ${questionList(set)}. For marking only, never say an answer before they try: ${markingList(set)}.${offer})`;
}

async function textSet(ctx: AppContext, connectionId: string, turnId: string, call: CallState, reach: Reach, lang: FlowLang): Promise<FlowResult> {
  const now = ctx.turn.now();
  const set = await readSet(ctx.store, reach.owner, now);
  if (!set || !reach.canText || !reach.learner || !ctx.cfg.recapFrom) {
    ctx.turn.log("practice_text_skipped", { connectionId, set: Boolean(set), canText: reach.canText });
    return set
      ? { kind: "note", note: readAloudNote(set, "Texting isn't available on this call, so tell them in a few words and ", reach) }
      : { kind: "note", note: `${HEAD} the learner wants the practice questions texted, but Kopallo no longer has them. Say so kindly and offer to make new ones. Don't say anything was sent.)` };
  }
  if (set.texted) {
    return { kind: "note", note: `${HEAD} Kopallo already texted these ${set.items.length} questions on this call. Tell them they're in their texts, from a number that may differ from the one they called.)` };
  }
  let why = "";
  if (!(await countPracticeText(ctx.store, connectionId, reach.owner, now))) {
    why = "Kopallo has texted the most practice for now, so ";
  } else {
    try {
      await ctx.ports.sendSms(reach.learner, ctx.cfg.recapFrom, questionsText(set));
      await saveSet(ctx.store, reach.owner, { ...set, texted: true });
      ctx.turn.log("practice_texted", { connectionId, questions: set.items.length, by: "flow" });
      const sent =
        lang === "zu"
          ? "Ngiyithumelile! Umyalezo ungavela kwenye inombolo."
          : lang === "af"
            ? "Gestuur! Die SMS kan van 'n ander nommer af kom."
            : "Sent! The text may come from a different number.";
      if (reach.canCallBack) return offerCheckBack(ctx, connectionId, turnId, lang, minutesFor(set.items.length), sent);
      if (lang !== "en") return say(ctx, connectionId, turnId, sent, "watch");
      return say(ctx, connectionId, turnId, `${sent} Work through them on paper, and tell me your answers when you're ready.`, "watch");
    } catch (err) {
      ctx.turn.log("practice_text_failed", { connectionId, by: "flow", ...smsFailure(err) });
      why = optedOut(err) ? "they've replied STOP to Kopallo texts, so " : "the text didn't send just now, so ";
    }
  }
  return { kind: "note", note: readAloudNote(set, `Texting didn't work: ${why}tell them in a few words. `, reach) };
}

/** The learner answered an offer Kopallo made. */
async function answerOffer(ctx: AppContext, connectionId: string, turnId: string, call: CallState, reach: Reach, lang: FlowLang, offer: Offer, answer: "yes" | "no"): Promise<FlowResult> {
  ctx.turn.log("flow_offer_answer", { connectionId, kind: offer.kind, answer });
  if (offer.kind === "pack") return { kind: "note", note: packAnswerNote(offer.date || null, answer) };
  if (offer.kind === "checkback") {
    if (answer === "yes" && reach.canCallBack && call.callerKey) return bookAndSay(ctx, connectionId, turnId, call, reach, lang, offer.minutes);
    return startTimer(ctx, connectionId, turnId, lang, offer.minutes * 60);
  }
  if (answer === "yes") return textSet(ctx, connectionId, turnId, call, reach, lang);
  const set = await readSet(ctx.store, reach.owner, ctx.turn.now());
  return set ? { kind: "note", note: readAloudNote(set, "They'd rather hear the questions than get a text. ", reach) } : { kind: "none" };
}

async function askForTime(ctx: AppContext, connectionId: string, turnId: string, call: CallState, reach: Reach, lang: FlowLang, ask: TimeAsk): Promise<FlowResult> {
  if (ask.justThinking) return startTimer(ctx, connectionId, turnId, lang, 60);
  const set = await freshSet(ctx, reach);
  const minutes = ask.seconds !== null ? Math.ceil(ask.seconds / 60) : set ? minutesFor(set.items.length) : 3;
  ctx.turn.log("flow_time_ask", { connectionId, minutes, callBack: ask.callBack, practice: set !== null });
  if (ask.seconds !== null && ask.seconds < MIN_CHECK_BACK_MINUTES * 60) return startTimer(ctx, connectionId, turnId, lang, ask.seconds);
  if (minutes > MAX_CHECK_BACK_MINUTES) {
    return {
      kind: "note",
      note: `${HEAD} the learner wants ${minutes} minutes. Kopallo can call back within ${MAX_CHECK_BACK_MINUTES} minutes at most, or book a call for later. In one short sentence, offer those two.)`,
    };
  }
  if (reach.canCallBack && call.callerKey) {
    if (ask.callBack) return bookAndSay(ctx, connectionId, turnId, call, reach, lang, minutes);
    return offerCheckBack(ctx, connectionId, turnId, lang, minutes);
  }
  return startTimer(ctx, connectionId, turnId, lang, minutes * 60);
}

async function askForPractice(ctx: AppContext, connectionId: string, turnId: string, call: CallState, reach: Reach, lang: FlowLang, ask: PracticeAsk): Promise<FlowResult> {
  if (!ask.topic) {
    ctx.turn.log("flow_practice_ask", { connectionId, count: ask.count, builtIn: false });
    const how =
      ask.count > READ_ALOUD_MAX
        ? `Make them with practice_questions in this reply (it checks the answers, and asks before texting them). Never read out a list of more than ${READ_ALOUD_MAX} questions.`
        : "Make them with practice_questions, then read them one at a time.";
    return { kind: "note", note: `${HEAD} the learner asked for ${ask.count} practice question${ask.count === 1 ? "" : "s"}. ${how})` };
  }
  const items = makeQuestions(ask.topic, ask.count);
  if (items.length === 0) return { kind: "none" };
  const set: PracticeSet = { id: ctx.newId(), topic: TOPIC_NAMES[ask.topic], items, at: ctx.turn.now(), texted: false };
  await saveSet(ctx.store, reach.owner, set);
  ctx.turn.log("flow_practice_ask", { connectionId, count: items.length, builtIn: true, topic: ask.topic });
  if (items.length <= READ_ALOUD_MAX || !reach.canText) {
    const why = items.length > READ_ALOUD_MAX ? "Texting isn't available on this call, so " : "";
    return { kind: "note", note: readAloudNote(set, why, reach) };
  }
  await putOffer(ctx, connectionId, { kind: "text", minutes: minutesFor(items.length) });
  ctx.turn.log("flow_offer", { connectionId, kind: "text", questions: items.length });
  const digits = lastDigits(reach.learner as string).split("").join(" ");
  if (lang !== "en") {
    return {
      kind: "note",
      note: `${HEAD} Kopallo made ${items.length} questions on ${set.topic} and checked the answers. In ${LANG_NAME[lang]}, ask only this: shall Kopallo text them to this phone, the number ending in ${digits}, or read them out? Don't read any question yet.)`,
    };
  }
  return say(
    ctx,
    connectionId,
    turnId,
    `I've made ${items.length} questions on ${set.topic}, and checked the answers. Shall I text them to this phone, the number ending in ${digits}, or would you rather I read them out?`,
    "watch",
  );
}

export const packOfferedKey = (connectionId: string) => `packoffer#${connectionId}`;

/** The study pack offer, said in code the first time a learner mentions a test coming. */
export function packOfferLine(dayWords: string): string {
  return `Good luck for your test${dayWords}! Want me to text you a study plan up to then, with checked practice questions? I can add a daily reminder text and a calendar link too.`;
}

/** What the AI is told once the learner answers the study pack offer. */
export function packAnswerNote(date: string | null, answer: "yes" | "no"): string {
  if (answer === "no") return `${HEAD} the learner said no to the study pack text. Say that's fine, and help with whatever they'd like to practise.)`;
  const when = date ? `test_date ${date}` : "test_date (they gave no day yet, so ask which day the test is in the same short question as the topics)";
  return `${HEAD} the learner said yes to the study pack. If you don't know yet which topics the test covers, ask that one short question first. Then call text_recap with ${when}, the topics, a mistake and practice_question (from this call, or a first step on the topic), and calendar true. Ask once whether they'd like a daily reminder text, and at what time; if yes, add daily_texts true and daily_time. For calculus topics Kopallo adds its own checked calculus questions. Everything is texted to their phone, with the private plan link, so never say you can't send a link.)`;
}

async function offerPack(ctx: AppContext, connectionId: string, turnId: string, lang: FlowLang, today: string, test: TestAsk): Promise<FlowResult> {
  // Once a call: after that, the AI carries on with it.
  const nowSec = Math.floor(ctx.turn.now() / 1000);
  if (!(await ctx.store.countWithin(packOfferedKey(connectionId), 1, nowSec + 3 * 3600))) return { kind: "none" };
  await putOffer(ctx, connectionId, { kind: "pack", minutes: 0, date: test.date ?? "" });
  ctx.turn.log("flow_offer", { connectionId, kind: "pack", days: test.date ? daysBetween(today, test.date) : 0 });
  const dayWords = sayTestDay(today, test.date);
  if (lang !== "en") {
    return {
      kind: "note",
      note: `${HEAD} the learner has a test${test.date ? ` on ${test.date}` : " coming"}. In ${LANG_NAME[lang]}, wish them luck in a few words and ask only this: would they like Kopallo to text them a study plan up to the test, with checked practice questions, and a daily reminder text and calendar link if they want? Ask nothing else.)`,
    };
  }
  return say(ctx, connectionId, turnId, packOfferLine(dayWords), "watch");
}

function flowLang(code: string): FlowLang {
  return code.startsWith("zu") ? "zu" : code.startsWith("af") ? "af" : "en";
}

/**
 * Runs before the AI on every prompt. `text` is what the learner just said;
 * it has already been queued as turn `turnId`.
 */
export async function runFlow(ctx: AppContext, connectionId: string, turnId: string, text: string): Promise<FlowResult> {
  const call = await ctx.store.getCall(connectionId);
  if (!call) return { kind: "none" };
  const lang = flowLang((await readLanguage({ cfg: ctx.cfg, store: ctx.store, now: () => ctx.turn.now() }, connectionId)).current);

  if (isGoodbye(text)) {
    await dropOffer(ctx, connectionId);
    ctx.turn.log("goodbye_heard", { connectionId, by: "flow" });
    return say(ctx, connectionId, turnId, GOODBYE_LINES[goodbyeLang(text) ?? lang], "goodbye");
  }

  const reach = reachOf(ctx, connectionId, call);
  const offer = await takeOffer(ctx, connectionId);
  // Live test 4: an answer to "text them or read them?" that wasn't a plain
  // yes went to the AI with the offer dropped, and the AI said it was sending
  // without sending anything. Now the answer is read more widely, a sound
  // like "um" leaves the offer waiting, and an unclear answer keeps the offer
  // for one more try and tells the AI exactly how to send it.
  let unclearNote: string | null = null;
  if (offer) {
    if (isFiller(text)) return { kind: "none" };
    const answer = offer.kind === "text" ? textOrRead(text) : yesOrNo(text);
    ctx.turn.log("flow_offer_heard", { connectionId, kind: offer.kind, answer: answer ?? "unclear" });
    if (answer) {
      await dropOffer(ctx, connectionId);
      return answerOffer(ctx, connectionId, turnId, call, reach, lang, offer, answer);
    }
    if ((offer.unclear ?? 0) >= 1) await dropOffer(ctx, connectionId);
    else await putOffer(ctx, connectionId, { ...offer, unclear: (offer.unclear ?? 0) + 1 });
    if (offer.kind === "text") {
      const set = await readSet(ctx.store, reach.owner, ctx.turn.now());
      if (set && !set.texted) {
        unclearNote = `${HEAD} Kopallo asked whether to text the ${set.items.length} practice questions to their phone or read them out, and their answer wasn't clear. If they want a text, call practice_questions with only number_ok true in this reply; say it's sent only if the tool's result says Texted. If they want them read, read them one at a time, slowly, saying the maths in words, and wait for each answer: ${questionList(set)}. For marking only, never say an answer before they try: ${markingList(set)}. If they said something else, answer it, then ask that one question again. Never say you're sending without calling the tool.)`;
      }
    }
  }

  const time = readTimeAsk(text);
  if (time) return askForTime(ctx, connectionId, turnId, call, reach, lang, time);

  const practice = readPracticeAsk(text);
  if (practice) return askForPractice(ctx, connectionId, turnId, call, reach, lang, practice);

  const zone = call.zone ?? ctx.cfg.timeZones[ctx.cfg.timeZones.length - 1].zone;
  const today = todayFor(ctx.turn.now(), zone);
  const test = readTestAsk(text, today);
  if (test && reach.canText) return offerPack(ctx, connectionId, turnId, lang, today, test);

  return unclearNote ? { kind: "note", note: unclearNote } : { kind: "none" };
}

import type { AppContext } from "../context";
import { endSession } from "../twilio/messages";
import { END_GOODBYE } from "../tutor/turn";
import { speakingMs } from "./quiet";
import { checkHangKey } from "./checkBack";
import { aiSaysItIsEnding, isVoicemailPrompt } from "./voicemail";

/**
 * Hanging up when the learner says goodbye.
 *
 * Twilio's ConversationRelay leaves ending the call to the app: Kopallo sends
 * an "end" message, and Twilio then asks the <Connect> action URL what to do
 * (here, hang up). Twilio doesn't say when the voice has finished speaking a
 * reply, so Kopallo waits about as long as the goodbye takes to say, and
 * hangs up only if the learner said nothing more in that time. "Bye... oh
 * wait, one more question" keeps the call going.
 *
 * Only a short line that is plainly a goodbye counts: "okay bye", "thanks,
 * that's all for today", "sala kahle", "totsiens". A line with a question or
 * "but", "wait" or "one more" never does.
 */

const GOODBYE_PHRASES = [
  /\bbye\b/,
  /\bbye[- ]?bye\b/,
  /\bgood ?bye\b/,
  /\bgood ?night\b/,
  /\bsee you\b/,
  /\bsee ya\b/,
  /\btalk (?:to you )?later\b/,
  // "That's it!" alone is often about an answer, so these need "for today" or "for now".
  /\bthat'?s (?:all|it) for (?:now|today|tonight)\b/,
  /\b(?:i'?m|i am) done for (?:now|today|tonight)\b/,
  /\b(?:speak|chat) (?:to you )?(?:later|soon|tomorrow)\b/,
  /\bcheers\b/,
  // Afrikaans
  /\btotsiens\b/,
  /\bbaai\b/,
  /\btot (?:later|siens)\b/,
  // isiZulu
  /\bsala(?:ni)? kahle\b/,
  /\bhamba kahle\b/,
  /\bsharp sharp\b/,
  /\b(?:so|si|sizo)?bonana\b/,
  // Setswana
  /\bsala sentle\b/,
  /\btsamaya sentle\b/,
];

/**
 * "I gotta go", "I need to leave now", "let me let you go": leaving, said as a
 * whole clause. Live test 10: "I gotta go." didn't hang up, because the old
 * pattern wanted the line to end right after "go", and Twilio's transcript
 * ends with a full stop. Each clause is read on its own, with the punctuation
 * taken off, so "Okay. I gotta go now!" counts, while "I have to go back to
 * step 2" doesn't: the clause goes on past the leaving words.
 */
const LEAVING_CLAUSE = new RegExp(
  "^" +
    // Words that can come first: "okay", "sorry", "thank you", "yeah so".
    "(?:(?:okay|ok|alright|all right|right|yeah|yes|so|um|uh|well|sorry|anyway|thanks|thank you|eish|ja|cool)\\s+)*" +
    "(?:(?:i|i've|ive|i have|i'm|im|i am|we|we've|we're)\\s+)?(?:really\\s+|actually\\s+|just\\s+)?" +
    "(?:gotta|got to|got ta|have to|have got to|need to|must|should|gonna|going to|better)\\s+" +
    "(?:go|run|leave|bounce|dip|head out|hang up|jet)" +
    // Words that can follow: "now", "sorry", "bye", "eat", "to bed".
    "(?:\\s+(?:now|right now|sorry|bye|guys|okay|ok|then|too|actually|home|eat|sleep|study|bath|to bed|to sleep|to class|to school|to work|soon|" +
    // Who they say it to: "I gotta go bro", "I have to go now Kopallo".
    "bro|bru|man|dude|mate|buddy|my guy|sir|ma'am|miss|boss|chief|kopallo|thanks|thank you|cheers))*$",
);

/** Other whole clauses that mean the learner is leaving. */
const LEAVING_OTHER = [
  /^(?:(?:okay|ok|alright|so|well) )*let me let you go$/,
  /^(?:(?:okay|ok|alright|so|well) )*(?:i'?m|i am) (?:leaving|off|heading out|going|signing off|logging off) now$/,
  /^(?:(?:okay|ok|alright|so|well) )*(?:i'?m|i am) (?:off|out|signing off)$/,
  /^(?:(?:okay|ok|alright|so|well) )*(?:i )?(?:have|must) go(?: now)?$/,
];

/** The line cut into clauses at its punctuation, each without quotes or extra spaces. */
function clausesOf(line: string): string[] {
  return line
    .split(/[.,!;:]+/)
    .map((c) => c.replace(/["()]/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** True when the clause says the learner is leaving. */
function leavingClause(c: string): boolean {
  return LEAVING_CLAUSE.test(c) || LEAVING_OTHER.some((re) => re.test(c));
}

/** True when one clause of the line says the learner is leaving. */
function saysLeaving(line: string): boolean {
  return clausesOf(line).some(leavingClause);
}

/** True when the clause is a goodbye or says the learner is leaving. */
function goodbyeClause(c: string): boolean {
  return leavingClause(c) || GOODBYE_PHRASES.some((re) => re.test(c));
}

function wordCount(s: string): number {
  return s ? s.split(" ").length : 0;
}

/** Words that mean the learner isn't finished, even with a goodbye in the line. */
const NOT_DONE = /\?|\b(?:but|wait|before|one more|another|question|how|what|why|help|explain|again|can you|could you|don'?t|not yet|hold on)\b/;

/** The longest line that still counts as a plain goodbye, in words. */
export const MAX_GOODBYE_WORDS = 10;
/**
 * A longer line still counts when every clause but a few words is a goodbye.
 * Live call on 6e8554f: "I have to go. I have to go. I gotta go." is 12 words,
 * so the old 10-word limit sent it to the AI and Kopallo never hung up.
 */
export const MAX_REPEATED_GOODBYE_WORDS = 30;
const MAX_OTHER_WORDS = 4;

export function isGoodbye(text: string): boolean {
  const line = text.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
  if (!line) return false;
  if (NOT_DONE.test(line)) return false;
  const words = wordCount(line);
  if (words <= MAX_GOODBYE_WORDS) return GOODBYE_PHRASES.some((re) => re.test(line)) || saysLeaving(line);
  if (words > MAX_REPEATED_GOODBYE_WORDS) return false;
  // Said more than once, or with a few words around it ("Sorry. Okay. I have to go. I gotta go now, bye.").
  const clauses = clausesOf(line);
  const goodbyes = clauses.filter(goodbyeClause);
  if (!goodbyes.length) return false;
  const otherWords = clauses.filter((c) => !goodbyeClause(c)).reduce((n, c) => n + wordCount(c), 0);
  return otherWords <= MAX_OTHER_WORDS;
}

/** The note the tutor gets with a goodbye, so the call ends on a short, warm wrap-up. */
export const GOODBYE_NOTE =
  "(Kopallo note, not said by the learner: the learner is saying goodbye. In one or two short, warm sentences, in the call's language, name one thing they did well on this call and, if there is one, the next thing to practise. Don't ask a question or offer anything. Kopallo hangs up after you.)";

/** How long after the goodbye has been said Kopallo waits before hanging up. */
export const GOODBYE_GRACE_MS = 2_000;
/** The longest Kopallo waits, so a long goodbye never keeps the Lambda running. */
export const MAX_GOODBYE_WAIT_MS = 20_000;
const STEP_MS = 500;

/** The text of the newest reply, to judge how long it takes to say. */
function lastReply(history: { role: string; content: unknown }[]): string {
  const m = [...history].reverse().find((h) => h.role === "assistant");
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content
    .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
    .join("");
}

export type GoodbyeOutcome = "ended" | "spoke" | "gone";

/** The record that says a goodbye is being said on this call, and by which turn. */
export function goodbyeKey(connectionId: string): string {
  return `bye#${connectionId}`;
}

/**
 * A cut-in while the goodbye is being said ("bye!", "thanks", a cough, the
 * line's own echo) no longer stops the hang-up. Kopallo waits this long after
 * it for the words to arrive, in case they were "wait, one more question".
 */
export const INTERRUPT_GRACE_MS = 2_500;
/** How long Kopallo waits for Twilio to close the call after the end message, before ending it through Twilio's API. */
export const END_CONFIRM_MS = 4_000;

/** Short replies to Kopallo's goodbye that mean the learner is still leaving: "okay bye", "thanks, you too". */
const LEAVING_REPLY = new RegExp(
  "^(?:(?:okay|ok|alright|all right|cool|thanks|thank you|thank you so much|you too|same to you|bye|bye bye|goodbye|good bye|cheers|sure|yes|yeah|yep|ja|sharp|later|night|good night|ngiyabonga|siyabonga|dankie|ke a leboga|sala kahle|totsiens|kopallo)\\s?)+$",
);

/** True when a line said while Kopallo is saying goodbye still means goodbye. */
export function isLeavingReply(text: string): boolean {
  const line = text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[.,!;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return false;
  return LEAVING_REPLY.test(line) || isGoodbye(text);
}

/**
 * After the goodbye reply in turn `turnId`, waits until it has been said and
 * hangs up, unless the learner said something that isn't a goodbye meanwhile.
 * `saidAt` is when the goodbye started being said (a follow-up "bye" takes
 * over a goodbye that is already playing, so it waits only for the rest).
 *
 * Live test 10: "I gotta go." didn't hang up. Each step now logs, so a call
 * shows where it stopped: goodbye_wait, goodbye_interrupt_ignored,
 * goodbye_stopped, hangup_sent (relay_end, then rest if needed),
 * hangup_confirmed or hangup_failed.
 */
export async function hangUpAfterGoodbye(ctx: AppContext, connectionId: string, turnId: string, saidAt?: number): Promise<GoodbyeOutcome> {
  const call = await ctx.store.getCall(connectionId);
  if (!call) {
    ctx.turn.log("goodbye_stopped", { connectionId, why: "call_gone" });
    return "gone";
  }
  if (call.activeTurn !== turnId) {
    ctx.turn.log("goodbye_stopped", { connectionId, why: "newer_line_first" });
    return "spoke";
  }
  const start = saidAt ?? ctx.turn.now();
  const full = Math.min(MAX_GOODBYE_WAIT_MS, speakingMs(lastReply(call.history)) + GOODBYE_GRACE_MS);
  let left = Math.max(STEP_MS, full - Math.max(0, ctx.turn.now() - start));
  await ctx.store
    .putRecord(goodbyeKey(connectionId), { turnId, at: start }, Math.floor(ctx.turn.now() / 1000) + 120)
    .catch(() => undefined);
  ctx.turn.log("goodbye_wait", { connectionId, waitMs: left, followUp: saidAt !== undefined });
  let interruptSeen = false;
  while (left > 0) {
    const step = Math.min(STEP_MS, left);
    await ctx.turn.sleep(step);
    left -= step;
    const now = await ctx.store.getCall(connectionId);
    if (!now) {
      ctx.turn.log("goodbye_stopped", { connectionId, why: "call_gone" });
      return "gone";
    }
    if (now.activeTurn === turnId) continue;
    if (typeof now.activeTurn === "string" && now.activeTurn.startsWith("interrupt-")) {
      // A cut-in during the goodbye: keep going, but give any words time to arrive.
      if (!interruptSeen) {
        interruptSeen = true;
        left = Math.max(left, INTERRUPT_GRACE_MS);
        ctx.turn.log("goodbye_interrupt_ignored", { connectionId });
      }
      continue;
    }
    // A newer line. Its own turn decides: "bye" takes the goodbye over, a question cancels it.
    ctx.turn.log("goodbye_stopped", { connectionId, why: "newer_line" });
    return "spoke";
  }
  const outcome = await endCallNow(ctx, connectionId, END_GOODBYE);
  if (outcome === "ended") ctx.turn.log("call_goodbye_end", { connectionId });
  return outcome;
}

/**
 * Ends the call: first the ConversationRelay end message (Twilio then asks
 * /connect-action, which answers <Hangup/>), then, if the call is still open
 * after END_CONFIRM_MS, through Twilio's REST API (Status=completed).
 */
export async function endCallNow(ctx: AppContext, connectionId: string, reason: string): Promise<GoodbyeOutcome> {
  const ok = await ctx.turn.send(connectionId, endSession(reason));
  ctx.turn.log("hangup_sent", { connectionId, method: "relay_end", ok, reason });
  if (!ok) return "gone";
  let callSid: string | undefined;
  for (let waited = 0; waited < END_CONFIRM_MS; waited += STEP_MS) {
    await ctx.turn.sleep(STEP_MS);
    const call = await ctx.store.getCall(connectionId).catch(() => null);
    if (!call) {
      // The socket closed, so Twilio ended the session.
      ctx.turn.log("hangup_confirmed", { connectionId, method: "relay_end", ms: waited + STEP_MS });
      return "ended";
    }
    callSid = call.callSid || callSid;
  }
  if (!callSid || !ctx.ports?.endCall) {
    ctx.turn.log("hangup_failed", { connectionId, method: "rest", why: callSid ? "no_rest_client" : "no_call_sid" });
    return "ended";
  }
  try {
    const status = await ctx.ports.endCall(callSid);
    ctx.turn.log("hangup_sent", { connectionId, method: "rest", status });
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    ctx.turn.log("hangup_failed", { connectionId, method: "rest", error: err instanceof Error ? err.name : "unknown", code: typeof code === "number" ? code : null });
  }
  return "ended";
}

/**
 * After a reply, hangs up if a check-back was booked in that turn ("I'll
 * call you back in 4 minutes to mark them"). "none" when there was no
 * check-back, so the usual quiet check runs instead. If the learner speaks
 * before Kopallo hangs up, the call carries on, and the check-back isn't
 * rung while they are still on it.
 */
export async function hangUpForCheckBack(ctx: AppContext, connectionId: string, turnId: string): Promise<GoodbyeOutcome | "none"> {
  const rec = await ctx.store.takeRecord(checkHangKey(connectionId), Math.floor(ctx.turn.now() / 1000));
  if (!rec) return "none";
  const outcome = await hangUpAfterGoodbye(ctx, connectionId, turnId);
  ctx.turn.log("check_back_hang_up", { connectionId, outcome });
  return outcome;
}

/**
 * After an AI reply: if the AI said it is ending the call now ("I'm ending
 * the call now. Goodbye."), hangs up once that has been said, the same way
 * as after a goodbye. "none" when the reply said no such thing. Live test 6:
 * the AI said this to a voicemail menu and the call ran on for a minute.
 */
export async function hangUpIfAiEnded(ctx: AppContext, connectionId: string, turnId: string, learnerText = ""): Promise<GoodbyeOutcome | "none"> {
  const call = await ctx.store.getCall(connectionId);
  if (!call || call.activeTurn !== turnId) return "none";
  const reply = lastReply(call.history);
  if (aiSaysItIsEnding(reply)) {
    ctx.turn.log("ai_said_end", { connectionId });
    return hangUpAfterGoodbye(ctx, connectionId, turnId);
  }
  // A leaving line the goodbye check missed, which the AI answered with a goodbye.
  if (learnerText && saidLeavingWord(learnerText) && aiSaidBye(reply)) {
    ctx.turn.log("ai_said_bye", { connectionId });
    return hangUpAfterGoodbye(ctx, connectionId, turnId);
  }
  // The learner said a leaving word and the AI didn't say goodbye (it asked a question, say): no hang-up, logged.
  if (learnerText && saidLeavingWord(learnerText)) ctx.turn.log("ai_bye_missed", { connectionId, asked: reply.includes("?") });
  return "none";
}

/** Words in the learner's line that mean they may be leaving. Bare "go" or "going" isn't enough ("I'm going to try 3"). */
const LEAVING_WORD =
  /\b(?:bye|goodbye|good ?night|gotta go|got to go|got ta go|have to go|need to go|must go|gonna go|going to go|go now|leave|leaving|later|sleep|i'?m off|log off|hang up)\b/;
/** A very short line Twilio may have misheard from "I gotta go" (live call on 6e8554f: "I go."). */
const SHORT_GO = /^(?:(?:okay|ok|so|yeah) )?i (?:go|gotta|got to)\.?$/;
/** A goodbye in the AI's reply. Live call on 6e8554f: "No problem, you can go… call back whenever you're ready. Good luck with…". */
const AI_BYE =
  /\b(?:bye|goodbye|good ?night|take care|talk soon|see you|sala kahle|totsiens|hamba kahle|you can go|off you go|go (?:well|safely)|good luck|call (?:me )?(?:back )?(?:whenever|any ?time)|(?:talk|speak|chat) (?:to you )?(?:soon|later|next time)|enjoy your (?:day|evening|night|weekend))\b/;

export function saidLeavingWord(text: string): boolean {
  const line = text.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
  if (NOT_DONE.test(line)) return false;
  return LEAVING_WORD.test(line) || SHORT_GO.test(line);
}

/** The AI's reply is a goodbye: it asks nothing, and its last sentence says goodbye ("Good luck with…" counts). */
export function aiSaidBye(reply: string): boolean {
  const line = reply.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
  if (!line || line.includes("?")) return false;
  const sentences = line.split(/(?<=[.!…])\s+/).filter(Boolean);
  return AI_BYE.test(sentences[sentences.length - 1] ?? "");
}

/**
 * When the caller's line is a voicemail box or a phone menu ("If you are
 * satisfied with your message, press 1"), ends the call at once, with no
 * reply: nobody is there to hear one, and every second of a call costs.
 * False when the line sounds like a learner.
 */
export async function hangUpOnVoicemail(ctx: AppContext, connectionId: string, text: string): Promise<boolean> {
  if (!isVoicemailPrompt(text)) return false;
  ctx.turn.log("voicemail_end", { connectionId, words: text.trim().split(/\s+/).length });
  await ctx.turn.send(connectionId, endSession(END_GOODBYE));
  return true;
}

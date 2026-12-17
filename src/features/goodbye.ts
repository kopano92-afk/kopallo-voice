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
    "(?:\\s+(?:now|right now|sorry|bye|guys|okay|ok|then|too|actually|home|eat|sleep|study|bath|to bed|to sleep|to class|to school|to work|soon))*$",
);

/** Other whole clauses that mean the learner is leaving. */
const LEAVING_OTHER = [
  /^(?:(?:okay|ok|alright|so|well) )*let me let you go$/,
  /^(?:(?:okay|ok|alright|so|well) )*(?:i'?m|i am) (?:leaving|off|heading out|going|signing off|logging off) now$/,
  /^(?:(?:okay|ok|alright|so|well) )*(?:i'?m|i am) (?:off|out|signing off)$/,
  /^(?:(?:okay|ok|alright|so|well) )*(?:i )?(?:have|must) go(?: now)?$/,
];

/** True when one clause of the line says the learner is leaving. */
function saysLeaving(line: string): boolean {
  return line
    .split(/[.,!;:]+/)
    .map((c) => c.replace(/["()]/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .some((c) => LEAVING_CLAUSE.test(c) || LEAVING_OTHER.some((re) => re.test(c)));
}

/** Words that mean the learner isn't finished, even with a goodbye in the line. */
const NOT_DONE = /\?|\b(?:but|wait|before|one more|another|question|how|what|why|help|explain|again|can you|could you|don'?t|not yet|hold on)\b/;

/** The longest line that still counts as a plain goodbye, in words. */
export const MAX_GOODBYE_WORDS = 10;

export function isGoodbye(text: string): boolean {
  const line = text.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
  if (!line) return false;
  if (line.split(" ").length > MAX_GOODBYE_WORDS) return false;
  if (NOT_DONE.test(line)) return false;
  return GOODBYE_PHRASES.some((re) => re.test(line)) || saysLeaving(line);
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

/**
 * After the goodbye reply in turn `turnId`, waits until it has been said and
 * hangs up, unless the learner said anything meanwhile.
 */
export async function hangUpAfterGoodbye(ctx: AppContext, connectionId: string, turnId: string): Promise<GoodbyeOutcome> {
  const call = await ctx.store.getCall(connectionId);
  if (!call) return "gone";
  if (call.activeTurn !== turnId) return "spoke";
  let left = Math.min(MAX_GOODBYE_WAIT_MS, speakingMs(lastReply(call.history)) + GOODBYE_GRACE_MS);
  while (left > 0) {
    const step = Math.min(STEP_MS, left);
    await ctx.turn.sleep(step);
    left -= step;
    if (!(await ctx.store.isActive(connectionId, turnId))) {
      ctx.turn.log("goodbye_cancelled", { connectionId });
      return "spoke";
    }
  }
  if (!(await ctx.turn.send(connectionId, endSession(END_GOODBYE)))) return "gone";
  ctx.turn.log("call_goodbye_end", { connectionId });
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
export async function hangUpIfAiEnded(ctx: AppContext, connectionId: string, turnId: string): Promise<GoodbyeOutcome | "none"> {
  const call = await ctx.store.getCall(connectionId);
  if (!call || call.activeTurn !== turnId) return "none";
  if (!aiSaysItIsEnding(lastReply(call.history))) return "none";
  ctx.turn.log("ai_said_end", { connectionId });
  return hangUpAfterGoodbye(ctx, connectionId, turnId);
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

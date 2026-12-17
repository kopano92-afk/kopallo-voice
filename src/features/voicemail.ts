/**
 * Hanging up on a voicemail box or a phone menu.
 *
 * Live test 6: a call Kopallo placed reached the learner's voicemail. The AI
 * heard "If you are satisfied with your message, press 1" and said "I'm
 * ending the call now. Goodbye.", but nothing hung up, because only the code
 * flows (a learner's goodbye, a booked check-back) ended a call. The call ran
 * on for about a minute, answering the menu.
 *
 * Two checks now end such a call in code, by the same path as a goodbye:
 *  - what the caller's line says sounds like a voicemail box or a phone menu;
 *  - the AI's own reply says it is ending the call.
 *
 * Both are kept narrow, because hanging up on a learner by mistake is worse
 * than a minute of voicemail. A learner who mentions "voicemail" once, or
 * says "press" in a maths problem, keeps the call.
 */

/** Phrases that only a recording or a phone menu says. One is enough. */
const STRONG: RegExp[] = [
  /\bsatisfied with (?:your|the) (?:message|recording)\b/,
  /\bleave (?:a|your) (?:message|voice ?mail)\b/,
  /\b(?:record|recording) (?:a|your) (?:message|voice ?mail)\b/,
  /\bafter the (?:tone|beep)\b/,
  /\bat the (?:tone|beep)\b/,
  /\bto (?:delete|re-?record|erase|listen to|review|send) (?:and re-?record|your message|the message|it)\b/,
  /\bpress (?:\d|one|two|three|four|five|six|seven|eight|nine|zero|star|hash|pound)(?: now)? (?:to|for)\b/,
  /\b(?:the )?(?:person|subscriber|number|customer) you (?:are|were|have) (?:calling|called|dialled|dialed|trying to reach)\b/,
  /\b(?:is|are) not available to take (?:your|the|this) call\b/,
  /\bmail ?box (?:is )?full\b/,
  /\bnot (?:able|available) to (?:answer|come to) the phone\b/,
];

/** Words a learner could say too. Two of them together count. */
const WEAK: RegExp[] = [
  /\bvoice ?mail\b/,
  /\bcustomer care\b/,
  /\bpress (?:\d|one|two|three|four|five|six|seven|eight|nine|zero|star|hash|pound)\b/,
  /\bplease hold\b/,
  /\bis (?:currently )?(?:not available|unavailable)\b/,
  /\bmessage\b.*\b(?:tone|beep)\b/,
  /\bmain menu\b/,
  /\bnot reachable\b/,
];

function clean(text: string): string {
  return text.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
}

/** True when the caller's line sounds like a voicemail box or a phone menu, not a learner. */
export function isVoicemailPrompt(text: string): boolean {
  const line = clean(text);
  if (!line) return false;
  if (STRONG.some((re) => re.test(line))) return true;
  return WEAK.filter((re) => re.test(line)).length >= 2;
}

/** The AI saying, in its own words, that it is ending the call now. */
const AI_ENDING: RegExp[] = [
  /\b(?:i'?m|i am) (?:now )?(?:ending|going to end) (?:the|this|our) call\b/,
  /\b(?:i'?m|i am) (?:now )?(?:hanging up|going to hang up)\b/,
  /\b(?:i'?ll|i will|let me) (?:now )?end (?:the|this|our) call\b/,
  /\b(?:i'?ll|i will|let me) (?:now )?hang up\b/,
  /\b(?:ending|end) (?:the|this) call now\b/,
  /\bhanging up now\b/,
];

/**
 * "I'll end the call when you say bye" is a promise, not an ending. "I'll
 * hang up and call you back" is a check-back, which its own code hangs up
 * for once it is booked, so an unbooked one never ends the call here.
 */
const AI_NOT_NOW = /\b(?:when|if|once|after|unless|until|whenever|before)\b|\b(?:call|ring|phone) (?:you )?back\b/;

/**
 * True when the AI's reply says it is ending the call now, so Kopallo hangs
 * up once it has been said. A reply that asks something, or ties the ending
 * to something later ("when you're done"), never counts.
 */
export function aiSaysItIsEnding(reply: string): boolean {
  const line = clean(reply);
  if (!line || line.endsWith("?")) return false;
  const sentences = line.split(/(?<=[.!])\s+/);
  return sentences.some((s) => AI_ENDING.some((re) => re.test(s)) && !AI_NOT_NOW.test(s));
}

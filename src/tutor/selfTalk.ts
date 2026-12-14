import type { ContentBlock, ContentBlockParam } from "@anthropic-ai/sdk/resources/messages";

/**
 * Small open models sometimes write their own planning into the reply, like
 * "User might give answer. Let's see what you get......", and a phone call
 * would read it out. This removes sentences that talk about the learner in
 * the third person or narrate what the tutor plans to do, stage directions
 * like "(pauses)", and long runs of dots. Maths in brackets, such as
 * (x + 2)(x + 3), is left alone.
 *
 * It runs on each phrase just before it is spoken, and on the stored reply,
 * so the model doesn't see its own self-talk on the next turn and copy it.
 */

const SELF_TALK: RegExp[] = [
  // Talking about the listener instead of to them.
  /^(?:so |now |ok(?:ay)?,? )?(?:the )?(?:user|learner|student|caller)(?:'s)? (?:might|may|will|would|could|should|is|has|seems|said|says|asked|asks|wants|needs|probably|likely|just|now|answered|gave|gives)\b/i,
  /\bthe (?:user|caller)\b/i,
  /\b(?:user|learner) (?:might|may|could|will) (?:give|say|answer|respond|reply|try)\b/i,
  // Narrating the plan.
  /^(?:now |so |ok(?:ay)?,? )?let'?s see what (?:you|they|he|she|the \w+) (?:get|gets|say|says|come up with|comes up with|do|does)\b/i,
  /^(?:now |so |ok(?:ay)?,? )?(?:i|we) (?:should|need to|must|will|'ll|am going to|'m going to) (?:respond|reply|answer (?:them|the)|wait for (?:the|their|a) (?:answer|reply|response)|ask them|give (?:a|them a) hint|switch to|use the \w+ tool|call (?:the )?\w+_\w+)\b/i,
  /^(?:my )?(?:response|reply|answer|plan|thought|note|internal note)s?:\s*$/i,
  /^wait(?:ing)? for (?:the |their |a )?(?:answer|reply|response)\b/i,
];

/** Stage directions in brackets or asterisks. Only words, never maths. */
const STAGE = /[([*]\s*(?:pause[sd]?|pausing|waits?|waiting|silence|laughs?|chuckles?|smiles?|thinking|sighs?|beat|short pause|long pause)[a-z ,.]*[)\]*]/gi;

/** A label some models put at the start of a reply. */
const LABEL = /^\s*(?:assistant|kopallo|tutor|response|reply)\s*:\s*/i;

function isSelfTalk(sentence: string): boolean {
  const t = sentence.trim();
  return SELF_TALK.some((re) => re.test(t));
}

/** Removes self-talk from a piece of text. Keeps the spacing at the ends so phrases still join up. */
export function stripSelfTalk(text: string): string {
  if (!text.trim()) return text;
  const lead = /^\s*/.exec(text)![0];
  const trail = /\s*$/.exec(text)![0];
  let body = text.replace(STAGE, " ").replace(/\.{4,}/g, "...").replace(LABEL, "");
  // Split after sentence ends, keeping the punctuation with its sentence.
  const parts = body.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [body];
  body = parts.filter((p) => p.trim() && !isSelfTalk(p)).join("").replace(/\s{2,}/g, " ").trim();
  return body ? `${lead}${body}${trail}` : "";
}

/** The stored copy of a reply, with self-talk taken out of its text. Tool calls are kept as they are. */
export function cleanReply(content: ContentBlock[]): ContentBlockParam[] {
  // A Claude reply with thinking must be stored exactly as it came back.
  if (content.some((b) => b.type === "thinking" || b.type === "redacted_thinking")) return content as ContentBlockParam[];
  const out: ContentBlockParam[] = [];
  for (const b of content) {
    if (b.type === "text") {
      const text = stripSelfTalk(b.text);
      if (text.trim()) out.push({ ...b, text } as ContentBlockParam);
      continue;
    }
    out.push(b as ContentBlockParam);
  }
  // Nothing but self-talk: keep the reply as it was, so the history stays valid.
  return out.length ? out : (content as ContentBlockParam[]);
}

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";

/**
 * Reads how a learner may be feeling from what the speech-to-text heard, so
 * the tutor can respond like a person would: check they're safe, slow down,
 * offer a break, or celebrate.
 *
 * ConversationRelay gives Kopallo text only, never the call's audio, so these
 * cues come from words (including the long "aaah" or "nooo" a transcriber
 * writes for a shout). They run in a few microseconds with no extra AI
 * request, so the voice loop is no slower and the free AI limits aren't used.
 *
 * A cue is a hint, never a label. It is added only to the request for the
 * turn it belongs to: it is not stored in the call's history, DynamoDB, the
 * study log, a report, a recap or the logs.
 */

export type CueKind = "self-harm" | "danger" | "shout" | "unwell" | "down" | "frustrated" | "quiet" | "pleased";

const PATTERNS: Record<Exclude<CueKind, "quiet">, RegExp> = {
  "self-harm":
    /\b(kill(ing)? myself|want(ed)? to die|wanna die|end (it all|my life)|hurt(ing)? myself|cut(ting)? myself|suicid\w*|don'?t want to (live|be alive|be here anymore)|better off dead|no reason to live)\b/,
  danger:
    /\b(hitting me|hit me|beat(ing|s)? me|hurt(ing|s)? me|kick(ing|s)? me|touch(ed|ing|es)? me|i'?m not safe|not safe here|unsafe|scared of (him|her|them|my \w+)|someone (is|'s) (in the house|outside|following me)|he'?s coming|she'?s coming|they'?re coming|call the police|abus(e|ed|ing|es) me)\b/,
  shout: /\b(a{2,}h+|ah{2,}|a{4,}|no{3,}|ow{2,}|ouch|stop it|leave me alone|get away( from me)?|shut up)\b/,
  unwell:
    /\b(cough(s|ing|ed)?|sneez\w*|i'?m sick|feel(ing)? (sick|ill|unwell)|not feeling (well|good)|fever|headache|sore throat|flu|(head|stomach|tummy|chest) (hurts|is sore|is hurting)|dizzy|can'?t breathe)\b/,
  down:
    /\b(sad|upset|lonely|bad day|rough day|horrible day|stress(ed|ful)|anxious|nervous|worried|scared|tired|exhausted|crying|i cried|i'?m crying|depressed|nobody likes me|no friends|bullied|heartbroken)\b/,
  frustrated:
    /\b(i (still )?don'?t (get|understand) (it|this|that)|don'?t get it|makes no sense|confus(ed|ing)|i give up|i quit|i hate (maths|math|this|it)|this is (so |too )?(hard|stupid|impossible|annoying)|i'?m (so |too )?(dumb|stupid|bad at this)|i can'?t do (this|it)|ugh+|argh+|whatever|what'?s the point)\b/,
  pleased:
    /\b(i get it( now)?|got it|oh i see|that makes sense|yay+|awesome|that was easy|so easy|i understand now|i did it|nailed it|cool)\b/,
};

/** What the tutor is asked to do for each cue. Fixed text: no learner words are ever copied in. */
const GUIDANCE: Record<CueKind, string> = {
  "self-harm":
    "their words may be about hurting themselves or not wanting to live. Put the maths aside and follow \"Keeping the learner safe\": respond with care, ask gently whether they're safe right now, and give the crisis line.",
  danger:
    "their words may mean someone is hurting them or they're not safe right now. Before anything else, gently ask whether they're safe right now. If they say they're in danger, give the emergency number first, as \"Keeping the learner safe\" says.",
  shout:
    "the speech-to-text heard something like a shout, a cry, or someone telling another person to stop. It may be nothing, like a game or a sibling. Pause the maths and ask once, kindly, whether everything is okay there.",
  unwell:
    "they mentioned coughing or not feeling well. Ask kindly whether they're okay and offer a short break or some water. Don't give medical advice; if it sounds serious, suggest they tell an adult nearby.",
  down:
    "they may be feeling down, stressed or tired. Acknowledge it warmly in your own words before any maths, and let them choose whether to talk a bit or carry on.",
  frustrated:
    "they may be frustrated or stuck. Slow down, try a smaller step or a different way of explaining rather than repeating the same one, and say something encouraging about their effort.",
  quiet:
    "their last few answers were very short. They may be tired, shy or unsure. Check in lightly and make the next step easy to answer.",
  pleased:
    "they sound pleased with how it went. Celebrate briefly and specifically, then keep the momentum.",
};

const ORDER: CueKind[] = ["self-harm", "danger", "shout", "unwell", "down", "frustrated", "quiet", "pleased"];
const SERIOUS = new Set<CueKind>(["self-harm", "danger", "shout"]);
const MAX_SCAN = 2000;

function words(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

/** What the learner said in earlier turns, newest last, without Kopallo's own notes. */
export function earlierLearnerLines(history: MessageParam[], max = 3): string[] {
  const out: string[] = [];
  for (const m of history) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    const said = m.content
      .flatMap((b) => (b.type === "text" ? b.text.split("\n") : []))
      .filter((l) => l.trim() && !l.trimStart().startsWith("("))
      .join(" ")
      .trim();
    if (said) out.push(said);
  }
  return out.slice(-max);
}

/**
 * Cues for this turn, most serious first. `now` is what the learner just
 * said; `before` is what they said in their last few turns.
 */
export function readCues(now: string, before: string[]): CueKind[] {
  const text = now.toLowerCase().replace(/[’`]/g, "'").slice(0, MAX_SCAN);
  if (!text.trim()) return [];
  const found = new Set<CueKind>();
  for (const kind of Object.keys(PATTERNS) as (keyof typeof PATTERNS)[]) {
    if (PATTERNS[kind].test(text)) found.add(kind);
  }
  const recent = [...before.slice(-2), now];
  if (recent.length === 3 && recent.every((l) => words(l) <= 2 && !/\d/.test(l))) found.add("quiet");
  // A worried or frustrated learner isn't also "pleased" because they said "cool".
  if (found.has("frustrated") || found.has("down") || [...found].some((k) => SERIOUS.has(k))) found.delete("pleased");
  return ORDER.filter((k) => found.has(k));
}

/** True when frustration showed up in an earlier turn too, so the tutor knows it's building. */
function repeated(kind: CueKind, before: string[]): boolean {
  if (kind !== "frustrated") return false;
  return before.some((l) => PATTERNS.frustrated.test(l.toLowerCase().replace(/[’`]/g, "'")));
}

/** One Kopallo note for the tutor, or null when there's nothing to say. */
export function cueNote(cues: CueKind[], before: string[] = []): string | null {
  if (cues.length === 0) return null;
  const parts = cues.slice(0, 3).map((k) => {
    const again = repeated(k, before) ? " This has come up more than once now, so offer a short break or a change of question." : "";
    return `${GUIDANCE[k]}${again}`;
  });
  return `(Kopallo note, not said by the learner: a hint read from their words only, so it may be wrong. Never name a feeling as a fact, never say a system noticed it, and never write it in the study log, notes, a recap or a report. Hint: ${parts.join(" Also: ")})`;
}

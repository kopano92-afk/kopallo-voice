/**
 * Turns Claude's streamed text into pieces ConversationRelay can speak.
 *
 * Text is sent in phrases, not single fragments: each send costs a network
 * call and a check that the caller hasn't cut in, and the voice sounds more
 * natural with a whole phrase. The first phrase goes out early so the tutor
 * starts talking quickly.
 */

const FIRST_MIN = 12;
const NEXT_MIN = 40;
const HARD_MAX = 160;
/** With no punctuation yet, the first phrase is cut at a space after this many characters... */
const FIRST_SOFT = 28;
/** ...once this much text has arrived. */
const FIRST_SOFT_WAIT = 48;

/** Strips characters a text-to-speech voice would read out or stumble on. */
export function forSpeech(text: string): string {
  return text
    .replace(/\*\*|__|`+|#+\s?/g, "")
    .replace(/\$+/g, "")
    .replace(/\\\(|\\\)|\\\[|\\\]/g, "")
    .replace(/[ \t]*\n+[ \t]*/g, " ");
}

const SUPERSCRIPT: Record<string, string> = { "²": " squared", "³": " cubed" };

/**
 * Maths symbols a voice would skip or read badly, said the way a South
 * African teacher says them: "x squared", "three over four", "minus",
 * "square root of". The prompt asks for words already; this catches what
 * slips through. Decimals keep their point ("2.5" is said "two point five").
 */
export function mathsForSpeech(text: string): string {
  return text
    .replace(/([A-Za-z0-9)])\^2\b/g, "$1 squared")
    .replace(/([A-Za-z0-9)])\^3\b/g, "$1 cubed")
    .replace(/([A-Za-z0-9)])\^\(([^()]{1,20})\)/g, "$1 to the power of $2")
    .replace(/([A-Za-z0-9)])\^(-?\w+)/g, "$1 to the power of $2")
    .replace(/[²³]/g, (c) => SUPERSCRIPT[c])
    .replace(/√\s*/g, "square root of ")
    .replace(/π/g, "pi")
    .replace(/\s*×\s*/g, " times ")
    .replace(/\s*÷\s*/g, " divided by ")
    .replace(/\s*≤\s*/g, " is less than or equal to ")
    .replace(/\s*≥\s*/g, " is greater than or equal to ")
    .replace(/\s*≠\s*/g, " is not equal to ")
    .replace(/\s*≈\s*/g, " is about ")
    .replace(/\s*=\s*/g, " equals ")
    .replace(/(\d)\s*\/\s*(\d)/g, "$1 over $2")
    .replace(/([0-9a-z)]) ?[−-] ?(?=\d|[a-z]\b|\()/g, (m, a: string) => (/\d/.test(a) && /^\d-$/.test(m) ? m : `${a} minus `))
    .replace(/([\w)]) ?\+ ?(?=[\w(])/g, "$1 plus ")
    .replace(/−/g, "minus ")
    .replace(/(\d)\s*%/g, "$1 percent")
    .replace(/ {2,}/g, " ");
}

export class SpeechChunker {
  private buffer = "";
  private sentAny = false;

  /** Adds streamed text and returns the phrases that are ready to speak. */
  push(text: string): string[] {
    this.buffer += forSpeech(text);
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut <= 0) break;
      const piece = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut);
      if (piece.trim()) {
        out.push(mathsForSpeech(piece));
        this.sentAny = true;
      }
    }
    return out;
  }

  /** Whatever is left once Claude has finished. */
  flush(): string | null {
    const rest = this.buffer;
    this.buffer = "";
    return rest.trim() ? mathsForSpeech(rest) : null;
  }

  private findCut(): number {
    const min = this.sentAny ? NEXT_MIN : FIRST_MIN;
    const b = this.buffer;
    if (b.length < min) return -1;
    // Prefer the end of a sentence or clause after the minimum length.
    const re = /[.!?;:,](?=\s)/g;
    re.lastIndex = min - 1;
    const m = re.exec(b);
    if (m && m.index < HARD_MAX) return m.index + 2;
    // The first words go out quickly even without a comma, so the voice starts
    // sooner: a long first sentence is cut at a space after FIRST_SOFT characters.
    if (!this.sentAny && b.length >= FIRST_SOFT_WAIT) {
      const space = b.indexOf(" ", FIRST_SOFT);
      if (space > 0 && space < FIRST_SOFT_WAIT) return space + 1;
    }
    if (b.length >= HARD_MAX) {
      const space = b.lastIndexOf(" ", HARD_MAX);
      return space > min ? space + 1 : HARD_MAX;
    }
    return -1;
  }
}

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

/** Strips characters a text-to-speech voice would read out or stumble on. */
export function forSpeech(text: string): string {
  return text
    .replace(/\*\*|__|`+|#+\s?/g, "")
    .replace(/\$+/g, "")
    .replace(/\\\(|\\\)|\\\[|\\\]/g, "")
    .replace(/[ \t]*\n+[ \t]*/g, " ");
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
        out.push(piece);
        this.sentAny = true;
      }
    }
    return out;
  }

  /** Whatever is left once Claude has finished. */
  flush(): string | null {
    const rest = this.buffer;
    this.buffer = "";
    return rest.trim() ? rest : null;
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
    if (b.length >= HARD_MAX) {
      const space = b.lastIndexOf(" ", HARD_MAX);
      return space > min ? space + 1 : HARD_MAX;
    }
    return -1;
  }
}

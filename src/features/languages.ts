import type { Config } from "../config";

/**
 * Languages a learner can switch to mid-call, and the ConversationRelay
 * "language" message that switches both the speech-to-text and the voice.
 *
 * What the providers support (checked 13 December 2026):
 * - Voice: ElevenLabs Eleven v4 speaks Afrikaans, isiZulu and Setswana (and
 *   English). No ElevenLabs model, and no Google or Amazon voice on Twilio,
 *   speaks isiXhosa or Sesotho.
 * - Speech-to-text: Deepgram Nova-3 lists Afrikaans (af, af-ZA), Zulu (zu)
 *   and Tswana (tn) as single languages. Xhosa is only in its mixed-language
 *   mode, and Sesotho isn't listed.
 * So Kopallo offers Afrikaans, isiZulu and Setswana, and says honestly that
 * isiXhosa and Sesotho can't be spoken on the line yet.
 */
export interface SwitchableLanguage {
  /** The code the learner's choice is known by, and the voice's language. */
  code: string;
  /** The code sent for speech-to-text (Deepgram's own code for the language). */
  transcription: string;
  /** The language's name as Kopallo says it. */
  name: string;
}

export const SWITCHABLE_LANGUAGES: readonly SwitchableLanguage[] = [
  { code: "af-ZA", transcription: "af-ZA", name: "Afrikaans" },
  { code: "zu-ZA", transcription: "zu", name: "isiZulu" },
  { code: "tn-ZA", transcription: "tn", name: "Setswana" },
];

/** South African languages Kopallo can't speak on the line yet, so the tutor can say so honestly. */
export const NOT_YET = ["isiXhosa", "Sesotho", "Sepedi", "Xitsonga", "Tshivenda", "isiNdebele", "siSwati"];

/** A tip for speaking each language well, given with every switch and note. */
export const LANGUAGE_TIPS: Record<string, string> = {
  "af-ZA": "Use standard Afrikaans.",
  "zu-ZA": "Use standard, simple isiZulu. Keep maths words like factor and equation in English if you're not sure of the isiZulu.",
  "tn-ZA":
    'Use standard Setswana (for example "ke a leboga", "go", "jang", "gore"), never Sesotho ("ho", "joang", "hore") or isiZulu. Keep maths words in English if you\'re not sure of the Setswana.',
};

/** The Deepgram model used for the extra languages. */
export const LANGUAGE_SPEECH_MODEL = "nova-3-general";

export function languageName(cfg: Config, code: string): string | null {
  if (code === cfg.language) return "English";
  return SWITCHABLE_LANGUAGES.find((l) => l.code === code && cfg.extraLanguages.includes(code))?.name ?? null;
}

/** Codes the learner can choose on this line: English first, then the extra languages. */
export function choices(cfg: Config): string[] {
  return cfg.extraLanguages.length ? [cfg.language, ...cfg.extraLanguages] : [];
}

/**
 * The message that switches the call's language. Going back to the main
 * language names only the codes, because the session already has its
 * settings. An extra language names its voice and speech model in full,
 * because the session may not have them yet.
 */
export function languageMessage(cfg: Config, code: string): string | null {
  if (code === cfg.language && cfg.extraLanguages.length) {
    return JSON.stringify({ type: "language", ttsLanguage: cfg.language, transcriptionLanguage: cfg.language });
  }
  const lang = SWITCHABLE_LANGUAGES.find((l) => l.code === code);
  if (!lang || !cfg.extraLanguages.includes(code)) return null;
  return JSON.stringify({
    type: "language",
    ttsLanguage: lang.code,
    ttsProvider: "ElevenLabs",
    voice: cfg.languageVoice,
    transcriptionLanguage: lang.transcription,
    transcriptionProvider: "Deepgram",
    speechModel: LANGUAGE_SPEECH_MODEL,
  });
}

function list(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** Names of the extra languages, as Kopallo says them ("Afrikaans, isiZulu or Setswana"). */
export function extraNames(cfg: Config): string {
  return list(cfg.extraLanguages.map((c) => SWITCHABLE_LANGUAGES.find((l) => l.code === c)?.name ?? c));
}

/** The note the tutor gets at the start of a call about switching language. */
export function languageNote(cfg: Config): string {
  if (!cfg.extraLanguages.length) {
    return "(Kopallo note, not said by the learner: this line speaks English only, so switching language isn't available.)";
  }
  return `(Kopallo note, not said by the learner: if the learner asks to talk in ${extraNames(cfg)}, or starts speaking one of them, Kopallo switches the call to their language by itself, line by line, and tells you; you can also use switch_language when they ask. English is also a choice. ${list(NOT_YET)} can't be spoken on this line yet: if they ask for one of those, say so kindly and offer the languages you can speak.)`;
}

/** What the tool name and the greeting can say: are there languages to switch to? */
export function switchingOn(cfg: Config): boolean {
  return cfg.extraLanguages.length > 0;
}

/**
 * A line for the spoken greeting that tells the caller about the other
 * languages. Only for South African numbers and website calls, where it is
 * most useful; on other lines the tutor still knows and can offer it.
 */
export function greetingLanguageLine(cfg: Config, learner: string): string {
  if (!switchingOn(cfg)) return "";
  if (!(learner.startsWith("+27") || learner.startsWith("client:"))) return "";
  return ` You can talk to me in English, ${extraNames(cfg)}.`;
}

import type { Config } from "../config";

/**
 * Languages a learner can switch to mid-call, and the ConversationRelay
 * "language" message that switches both the speech-to-text and the voice.
 *
 * What the providers support (checked 16 December 2026):
 * - Voice: ElevenLabs Eleven v4 speaks Afrikaans, isiZulu and Setswana (and
 *   English). No ElevenLabs model, and no Google or Amazon voice on Twilio,
 *   speaks isiXhosa or Sesotho.
 * - Speech-to-text: Deepgram Nova-3 lists Afrikaans (af, af-ZA) and Tswana
 *   (tn) as single languages. Zulu (zu) and Xhosa (xh) are only in its
 *   mixed-language mode, "multi", which also hears English in the same
 *   sentence. Sesotho isn't listed.
 * - Twilio refused the bare Deepgram code "zu" on the first live call (error
 *   64107, "Value of 'transcriptionLanguage' is invalid"). A refused
 *   language message changes nothing, so the call stays in the old language.
 *   Kopallo therefore sends the region code first (zu-ZA, af-ZA, tn-ZA) and,
 *   if Twilio refuses that too, tries once more with a fallback: "multi" for
 *   isiZulu and Afrikaans, the bare "tn" for Setswana. Only after both are
 *   refused does the tutor say it can't switch.
 * - Second live call (16 December 2026, CloudWatch): Twilio refused "zu-ZA"
 *   for Deepgram too and accepted the retry with "multi" (language_switch_sent
 *   zu-ZA attempt 0, then language_switch_accepted multi attempt 1). So
 *   isiZulu now goes straight to "multi", and Afrikaans tries "multi" first
 *   with "af-ZA" as its fallback. The isiZulu voice (ElevenLabs, zu-ZA) was
 *   accepted in the same message.
 * - The same call: the line refused "switch to
 *   Setswana". Until a live call shows Twilio accepting it, Setswana is off
 *   by default (EXTRA_LANGUAGES=af-ZA,zu-ZA) and Kopallo never offers it;
 *   adding tn-ZA to EXTRA_LANGUAGES turns it back on.
 * So Kopallo offers Afrikaans and isiZulu, and says honestly which languages
 * can't be spoken on the line yet.
 */
export interface SwitchableLanguage {
  /** The code the learner's choice is known by, and the voice's language. */
  code: string;
  /** Speech-to-text codes to try, in order ("multi" is the one Twilio accepted live for isiZulu). */
  transcriptions: readonly string[];
  /** Whether Deepgram's mixed-language mode hears this language, so English can be mixed in. */
  mixable: boolean;
  /** The language's name as Kopallo says it. */
  name: string;
}

/** Deepgram's mixed-language code: it hears English and the other language in one sentence. */
export const MULTI = "multi";

export const SWITCHABLE_LANGUAGES: readonly SwitchableLanguage[] = [
  { code: "af-ZA", transcriptions: [MULTI, "af-ZA"], mixable: true, name: "Afrikaans" },
  { code: "zu-ZA", transcriptions: [MULTI], mixable: true, name: "isiZulu" },
  { code: "tn-ZA", transcriptions: ["tn-ZA", "tn"], mixable: false, name: "Setswana" },
];

export function findLanguage(code: string): SwitchableLanguage | undefined {
  return SWITCHABLE_LANGUAGES.find((l) => l.code === code);
}

/**
 * The speech-to-text codes to try for a switch, in order. A mixed switch
 * listens with "multi" first, because that is the mode that hears English
 * and the other language together, and falls back to the region code.
 * Going back to English listens in "multi" too when the call started that
 * way (LISTEN_MIXED), so Kopallo can still hear the learner change language,
 * with plain English as the fallback. `multiOk` is false once Twilio has
 * refused "multi" on this call.
 */
export function transcriptionsFor(cfg: Config, code: string, mix = false, multiOk = true): readonly string[] {
  const useMulti = multiOk && mixedListening(cfg);
  if (code === cfg.language) return useMulti ? [MULTI, cfg.language] : [cfg.language];
  const lang = findLanguage(code);
  if (!lang) return [];
  const codes = mix && lang.mixable ? [MULTI, ...lang.transcriptions.filter((c) => c !== MULTI)] : [...lang.transcriptions];
  return multiOk ? codes : codes.filter((c) => c !== MULTI);
}

/** Whether calls listen in mixed mode from the start: on, with a language Deepgram's mixed mode hears. */
export function mixedListening(cfg: Config): boolean {
  return cfg.listenMixed && cfg.extraLanguages.some((c) => findLanguage(c)?.mixable);
}

/**
 * The message sent as a call starts, so Deepgram listens in mixed mode
 * ("multi") while the voice stays English. Twilio's docs: with
 * transcriptionLanguage "multi" the speech-to-text "dynamically classif[ies]
 * caller speech per utterance" and puts the language it heard in each
 * prompt's "lang". Only the listening part is sent, so the voice and the
 * greeting being spoken are left alone.
 */
export function listenMixedMessage(): string {
  return JSON.stringify({ type: "language", transcriptionLanguage: MULTI, transcriptionProvider: "Deepgram", speechModel: LANGUAGE_SPEECH_MODEL });
}

/** The language in a prompt's "lang" tag from mixed listening ("zu", "af-ZA", "en-US"), as Kopallo's short code. */
export function tagLanguage(tag: string | null | undefined): "en" | "af" | "zu" | "tn" | null {
  const base = (tag ?? "").toLowerCase().split(/[-_]/)[0];
  return base === "en" || base === "af" || base === "zu" || base === "tn" ? base : null;
}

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
  const lang = findLanguage(code);
  return lang && cfg.extraLanguages.includes(code) ? lang.name : null;
}

/** Codes the learner can choose on this line: English first, then the extra languages. */
export function choices(cfg: Config): string[] {
  return cfg.extraLanguages.length ? [cfg.language, ...cfg.extraLanguages] : [];
}

/**
 * The message that switches the call's language. Going back to the main
 * language names only the codes, because the session already has its
 * settings. An extra language names its voice and speech model in full,
 * because the session may not have them yet. `transcription` picks one of
 * the codes from transcriptionsFor; it defaults to the first.
 */
export function languageMessage(cfg: Config, code: string, transcription?: string): string | null {
  if (code === cfg.language && cfg.extraLanguages.length) {
    if (transcription === MULTI) {
      return JSON.stringify({
        type: "language",
        ttsLanguage: cfg.language,
        transcriptionLanguage: MULTI,
        transcriptionProvider: "Deepgram",
        speechModel: LANGUAGE_SPEECH_MODEL,
      });
    }
    return JSON.stringify({ type: "language", ttsLanguage: cfg.language, transcriptionLanguage: cfg.language });
  }
  const lang = findLanguage(code);
  if (!lang || !cfg.extraLanguages.includes(code)) return null;
  const heard = transcription ?? lang.transcriptions[0];
  if (heard === MULTI ? !lang.mixable : !lang.transcriptions.includes(heard)) return null;
  return JSON.stringify({
    type: "language",
    ttsLanguage: lang.code,
    ttsProvider: "ElevenLabs",
    voice: cfg.languageVoice,
    transcriptionLanguage: heard,
    transcriptionProvider: "Deepgram",
    speechModel: LANGUAGE_SPEECH_MODEL,
  });
}

function list(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** Names of the extra languages, as Kopallo says them ("Afrikaans, isiZulu or Setswana"). */
export function extraNames(cfg: Config): string {
  return list(cfg.extraLanguages.map((c) => findLanguage(c)?.name ?? c));
}

/**
 * Languages Kopallo can't speak on this line: the ones no voice or
 * speech-to-text on Twilio handles yet, and switchable ones that are turned
 * off here (Setswana is off by default until a live call shows Twilio
 * accepts it).
 */
export function notOnLine(cfg: Config): string[] {
  const off = SWITCHABLE_LANGUAGES.filter((l) => !cfg.extraLanguages.includes(l.code)).map((l) => l.name);
  return [...off, ...NOT_YET];
}

/** The note the tutor gets at the start of a call about switching language. */
export function languageNote(cfg: Config): string {
  if (!cfg.extraLanguages.length) {
    return "(Kopallo note, not said by the learner: this line speaks English only, so switching language isn't available.)";
  }
  const on = [`English (${cfg.language})`, ...cfg.extraLanguages.map((c) => `${findLanguage(c)?.name ?? c} (${c})`)];
  const mixable = cfg.extraLanguages.map((c) => findLanguage(c)).filter((l) => l?.mixable).map((l) => l!.name);
  const mixing = mixable.length ? ` If they mix English with ${list(mixable)}, Kopallo listens for both and you mix the same way.` : "";
  return `(Kopallo note, not said by the learner: this line speaks ${list(on)}. When the learner asks for one or starts speaking it, Kopallo switches the call by itself and tells you.${mixing} ${list(notOnLine(cfg))} can't be spoken on this line yet: never offer them, and if asked, say so kindly and offer the ones above.)`;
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

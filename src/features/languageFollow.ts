import type { Config } from "../config";
import type { CallState, CallStore } from "../store/types";
import { LANGUAGE_TIPS, choices, languageName, switchingOn } from "./languages";
import { LANGUAGE_TOOL, languageKey, type ToolRunner } from "./tools";

/**
 * Follows the learner's language line by line. Before each reply, Kopallo
 * looks at the words the learner just said. If they are clearly in another
 * language this line speaks (English, Afrikaans, isiZulu or Setswana), it
 * switches the call (voice and hearing) before the tutor answers, and tells
 * the tutor which language to reply in. A mixed line counts as the language
 * most of its words are in. A word or two ("yebo", "ja", "okay") never
 * switches, so a learner who answers "yes" in another language stays put.
 *
 * It uses short lists of common words, so it costs nothing and adds no
 * delay. It only reads the words for this turn; nothing is stored or logged
 * but the language code.
 */

export type DetectedCode = "en" | "af" | "zu" | "tn" | "st" | "xh";

const WORDS: Record<DetectedCode, ReadonlySet<string>> = {
  en: new Set(
    "the what how is are do does did you and we get can why because answer so it this that my name when which please okay yes help me to of in with factor factors equation think know understand don't dont wait again test friday maths math number negative positive solve what's whats i'm im was were there they them have has will would could should not got right wrong now go".split(" "),
  ),
  af: new Set(
    "ek nie wat die jy jou julle hoe maar verstaan asseblief dankie nou getal getalle negatief positief wiskunde het sal hierdie daardie daar omdat antwoord vraag nee goed baie van dit waar wanneer hoekom kan moet gaan praat afrikaans ons hulle iets niks weet dink vergelyking faktore oplos gelyk vir uit eers gee kry bietjie regtig reg verkeerd toets vrydag vandag skool huiswerk wil 'n is".split(" "),
  ),
  zu: new Set(
    "yebo cha angazi ngiyabonga siyabonga sawubona ngicela kodwa manje impendulo inombolo izinombolo uma lokhu yini kanjani kungani ngoba futhi kahle kakhulu ngiyaqonda angiqondi isizulu ukuthi mina wena thina sicela umbuzo izibalo namhlanje kusasa isikole umsebenzi ukuhlola kuphi unjani ngiyaphila ngubani ngani phinda lapho khona".split(" "),
  ),
  tn: new Set(
    "ke go gore jang eng batla kopa dumela dumelang leboga nnyaa ee fela thata tlhaloganya karabo palo dipalo rra mma sentle sekolo jaanong bua setswana gompieno kamoso potso tiro thuso rona nna ga le re ka".split(" "),
  ),
  st: new Set("ho hore joang hantle kea leboha ntate sesotho ntho hona jwale kajeno".split(" ")),
  xh: new Set("ndiya enkosi molo ewe andiqondi ndicela isixhosa ndifuna kutheni".split(" ")),
};

/** isiZulu verb forms that the word list can't hold: "ngifuna", "angikwazi", "ukubala". */
const ZULU_FORMS = /^(?:ngi|angi|sengi|ngizo|uku)[a-z]{3,}$/;
/** Setswana word starts that English and isiZulu don't use: "tlhaloganya", "tshwanetse". */
const TSWANA_FORMS = /^(?:tlha|tsh|ntsh)[a-z]{3,}$/;

/** The code the line uses for each detected language, when this line can speak it. */
function codeFor(cfg: Config, d: DetectedCode): string | null {
  if (d === "en") return cfg.language;
  const want = { af: "af-ZA", zu: "zu-ZA", tn: "tn-ZA" }[d as "af" | "zu" | "tn"];
  return want && cfg.extraLanguages.includes(want) ? want : null;
}

const NOT_ON_LINE: Partial<Record<DetectedCode, string>> = { st: "Sesotho", xh: "isiXhosa" };

/**
 * The language most of the words are in, when it is clear: at least two of
 * its words, at least two fifths of the line, and twice the next language.
 */
export function detectLanguage(text: string): DetectedCode | null {
  const words = text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .split(/[^a-z'êëéèôûîï]+/)
    .filter((w) => w && w !== "'");
  if (words.length < 2) return null;
  const score = { en: 0, af: 0, zu: 0, tn: 0, st: 0, xh: 0 } as Record<DetectedCode, number>;
  for (const w of words) {
    for (const code of Object.keys(WORDS) as DetectedCode[]) if (WORDS[code].has(w)) score[code]++;
    if (!WORDS.zu.has(w) && ZULU_FORMS.test(w)) score.zu++;
    if (!WORDS.tn.has(w) && TSWANA_FORMS.test(w)) score.tn++;
  }
  const ranked = (Object.keys(score) as DetectedCode[]).sort((a, b) => score[b] - score[a]);
  const [best, next] = [ranked[0], ranked[1]];
  if (score[best] < 2 || score[best] < words.length * 0.4 || score[best] < score[next] * 2) return null;
  return best;
}

export interface LanguageFollowDeps {
  cfg: Config;
  store: CallStore;
  tools: ToolRunner;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
}

/** The call's language for this turn (after any switch) and a note for the tutor about it. */
export interface LanguageTurn {
  language: string;
  note: string;
}

/** Works out this turn's language, switching the call first when needed. */
export type LanguageFollower = (connectionId: string, state: CallState, learnerWords: string) => Promise<LanguageTurn | null>;

export function makeLanguageFollower(deps: LanguageFollowDeps): LanguageFollower {
  const { cfg, store } = deps;
  return async (connectionId, state, learnerWords) => {
    if (!switchingOn(cfg)) return null;
    const rec = await store.getRecord(languageKey(connectionId), Math.floor(deps.now() / 1000));
    let current = typeof rec?.current === "string" && languageName(cfg, rec.current) ? rec.current : cfg.language;
    const detected = learnerWords.trim() ? detectLanguage(learnerWords) : null;
    const target = detected ? codeFor(cfg, detected) : null;
    let switched = false;
    if (target && target !== current) {
      const r = await deps.tools(connectionId, state, LANGUAGE_TOOL, { language: target });
      if (!r.isError) {
        current = target;
        switched = true;
        deps.log("language_followed", { connectionId, to: target });
      }
    }
    const name = languageName(cfg, current) ?? "English";
    const tip = LANGUAGE_TIPS[current] ? ` ${LANGUAGE_TIPS[current]}` : "";
    const head = "(Kopallo note, not said by the learner:";
    if (switched) {
      return { language: current, note: `${head} the learner's latest words are in ${name}, so Kopallo has switched the call to ${name}. Reply only in ${name}.${tip})` };
    }
    const other = detected && !target ? NOT_ON_LINE[detected] : undefined;
    if (other) {
      const names = choices(cfg).map((c) => languageName(cfg, c)).join(", ");
      return {
        language: current,
        note: `${head} the call is in ${name}. The learner's words look like ${other}, which this line can't speak yet. Kindly say so in ${name} and offer ${names}.${tip})`,
      };
    }
    return { language: current, note: `${head} the call is in ${name}. Reply only in ${name}.${tip})` };
  };
}

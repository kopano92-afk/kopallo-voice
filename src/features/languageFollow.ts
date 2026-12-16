import type { Config } from "../config";
import type { CallState, CallStore } from "../store/types";
import { LANGUAGE_TIPS, choices, findLanguage, languageName, notOnLine, switchingOn, tagLanguage } from "./languages";
import { noteAccepted, readLanguage } from "./languageSwitch";
import { LANGUAGE_TOOL, type ToolRunner } from "./tools";

/**
 * Follows the learner's language line by line. Before each reply, Kopallo
 * looks at the words the learner just said. If they are clearly in another
 * language this line speaks (English, Afrikaans, isiZulu or Setswana), it
 * switches the call (voice and hearing) before the tutor answers, and tells
 * the tutor which language to reply in. A mixed line counts as the language
 * most of its words are in. A word or two ("yebo", "ja", "okay") never
 * switches, so a learner who answers "yes" in another language stays put.
 *
 * Mixing: many South African learners mix English with isiZulu or Afrikaans
 * in one sentence ("angazi how to factorise lokhu"). When a line has at
 * least two English words and at least two isiZulu or Afrikaans words,
 * Kopallo switches the call to mixed listening (Deepgram's "multi" mode,
 * which hears both) with that language's voice, and tells the tutor to
 * answer in the same mix. While the call is mixing, a line in only English
 * or only that language doesn't switch it back, so the learner can drift
 * between the two as people do. Setswana can't be mixed: Deepgram's mixed
 * mode doesn't hear it.
 *
 * Asking: "switch to isiZulu", "can you speak Afrikaans", "ngesiZulu" or
 * "praat Afrikaans" switches the call straight away, before the tutor
 * answers, whatever language the request itself is said in. (On the second
 * live call a request said in English first switched the call back to
 * English, and the tutor was told "reply only in English", so the second
 * switch never happened.) Asking for a language the line can't speak
 * changes nothing, and the tutor is told to say so and offer the others.
 *
 * Hearing: a call that listens in mixed mode (see listenMixedAtStart) gets
 * the language Twilio heard with each line. When the word lists can't tell,
 * that tag decides, for lines of three words or more.
 *
 * It uses short lists of common words, so it costs nothing and adds no
 * delay. It only reads the words for this turn; nothing is stored or logged
 * but the language code.
 */

/** Where Kopallo keeps the language Twilio heard in the learner's newest line, while listening in mixed mode. */
export const heardTagKey = (connectionId: string) => `heard#${connectionId}`;

export type DetectedCode = "en" | "af" | "zu" | "tn" | "st" | "xh";

const WORDS: Record<DetectedCode, ReadonlySet<string>> = {
  en: new Set(
    "the what how is are do does did you and we get can why because answer so it this that my name when which please okay yes help me to of in with factor factors equation think know understand don't dont wait again test friday maths math number negative positive solve what's whats i'm im was were there they them have has will would could should not got right wrong now go".split(" "),
  ),
  af: new Set(
    "ek nie wat die jy jou julle hoe maar verstaan asseblief dankie nou getal getalle negatief positief wiskunde het sal hierdie daardie daar omdat antwoord vraag nee goed baie van dit waar wanneer hoekom kan moet gaan praat afrikaans ons hulle iets niks weet dink vergelyking faktore oplos gelyk vir uit eers gee kry bietjie regtig reg verkeerd toets vrydag vandag skool huiswerk wil 'n is".split(" "),
  ),
  zu: new Set(
    "yebo cha angazi ngiyabonga siyabonga sawubona ngicela kodwa manje impendulo inombolo izinombolo uma lokhu yini kanjani kungani ngoba futhi kahle kakhulu ngiyaqonda angiqondi isizulu ukuthi mina wena thina sicela umbuzo izibalo namhlanje kusasa isikole umsebenzi ukuhlola kuphi unjani ngiyaphila ngubani ngani phinda lapho khona ngicela ngisize siza usizo funda bala isibalo izibalo ukubala hhayi hayi kulungile unjani ngikhona nami wena yena bona kancane khuluma lapha lana ini nini kanjani zama angiqondi ngiyezwa qonda chaza ngichazele ngiqedile sengiqedile nje lokho yilokho yilo kunjalo impela ngempela akukho akunjalo ngifuna ngizama sesha ngiyacela uthisha bheka".split(" "),
  ),
  tn: new Set(
    "ke go gore jang eng batla kopa dumela dumelang leboga nnyaa ee fela thata tlhaloganya karabo palo dipalo rra mma sentle sekolo jaanong bua setswana gompieno kamoso potso tiro thuso rona nna ga le re ka".split(" "),
  ),
  st: new Set("ho hore joang hantle kea leboha ntate sesotho ntho hona jwale kajeno".split(" ")),
  xh: new Set("ndiya enkosi molo ewe andiqondi ndicela isixhosa ndifuna kutheni".split(" ")),
};

/** isiZulu verb forms that the word list can't hold: "ngifuna", "angikwazi", "ukubala". */
const ZULU_FORMS = /^(?:ngi|angi|sengi|ngizo|uku|siya|uya|baya|kuya|niya|ziya|liya|angisa|asi|awu)[a-z]{3,}$/;
/** Setswana word starts that English and isiZulu don't use: "tlhaloganya", "tshwanetse". */
const TSWANA_FORMS = /^(?:tlha|tsh|ntsh)[a-z]{3,}$/;

/** The code the line uses for each detected language, when this line can speak it. */
function codeFor(cfg: Config, d: DetectedCode): string | null {
  if (d === "en") return cfg.language;
  const want = { af: "af-ZA", zu: "zu-ZA", tn: "tn-ZA" }[d as "af" | "zu" | "tn"];
  return want && cfg.extraLanguages.includes(want) ? want : null;
}

const NOT_ON_LINE: Partial<Record<DetectedCode, string>> = { st: "Sesotho", xh: "isiXhosa" };

function list(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The language most of the words are in, when it is clear: at least two of
 * its words, at least two fifths of the line, and twice the next language.
 */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .split(/[^a-z'êëéèôûîï]+/)
    .filter((w) => w && w !== "'");
}

function scoreWords(words: string[]): Record<DetectedCode, number> {
  const score = { en: 0, af: 0, zu: 0, tn: 0, st: 0, xh: 0 } as Record<DetectedCode, number>;
  for (const w of words) {
    for (const code of Object.keys(WORDS) as DetectedCode[]) if (WORDS[code].has(w)) score[code]++;
    if (!WORDS.zu.has(w) && ZULU_FORMS.test(w)) score.zu++;
    if (!WORDS.tn.has(w) && TSWANA_FORMS.test(w)) score.tn++;
  }
  return score;
}

/**
 * A line that mixes English with isiZulu or Afrikaans: at least two words of
 * each, and the other language at least a quarter of the words it knows.
 * Returns the language mixed with English, or null.
 */
export function detectMix(text: string): "zu" | "af" | null {
  const words = wordsOf(text);
  if (words.length < 4) return null;
  const score = scoreWords(words);
  if (score.en < 2) return null;
  const other: "zu" | "af" = score.zu >= score.af ? "zu" : "af";
  const n = score[other];
  if (n < 2 || n < (n + score.en) * 0.25) return null;
  // Setswana, Sesotho or isiXhosa words make it something else.
  if (score.tn + score.st + score.xh >= n) return null;
  return other;
}

/** The shortest all-English line that takes a mixing call back to English. */
export const BACK_TO_ENGLISH_WORDS = 8;

/** A line of at least eight words with English words and none from another language. */
export function isLongPureEnglish(text: string): boolean {
  const words = wordsOf(text);
  if (words.length < BACK_TO_ENGLISH_WORDS) return false;
  // Words both languages use ("is", "in") don't count against English.
  const other = scoreWords(words.filter((w) => !WORDS.en.has(w)));
  return scoreWords(words).en >= 2 && other.af + other.zu + other.tn + other.st + other.xh === 0;
}

export function detectLanguage(text: string): DetectedCode | null {
  const words = wordsOf(text);
  if (words.length < 2) return null;
  const score = scoreWords(words);
  const ranked = (Object.keys(score) as DetectedCode[]).sort((a, b) => score[b] - score[a]);
  const [best, next] = [ranked[0], ranked[1]];
  if (score[best] < 2 || score[best] < words.length * 0.4 || score[best] < score[next] * 2) return null;
  return best;
}

/** Names a learner may use for each language, in English and in the languages themselves. */
const LANGUAGE_NAMES: [string, RegExp][] = [
  ["en", /^(?:english|isingisi|ngesingisi|sekgoa|engels)$/],
  ["af", /^(?:afrikaans|isibhunu|ngesibhunu|seburu|sebhunu)$/],
  ["zu", /^(?:zulu|isizulu|ngesizulu|sizulu)$/],
  ["tn", /^(?:setswana|tswana|sitswana|isitswana|ngesitswana)$/],
  ["Sesotho", /^(?:sesotho|sotho|sesuthu)$/],
  ["isiXhosa", /^(?:xhosa|isixhosa|ngesixhosa)$/],
  ["Sepedi", /^(?:sepedi|pedi)$/],
  ["Xitsonga", /^(?:xitsonga|tsonga|shangaan)$/],
  ["Tshivenda", /^(?:tshivenda|venda)$/],
  ["siSwati", /^(?:siswati|swati)$/],
  ["isiNdebele", /^(?:isindebele|ndebele)$/],
];
/** Words that ask for a language: "switch to", "speak", "in", isiZulu "khuluma", Afrikaans "praat", Setswana "bua" and "ka". */
const ASK_WORDS = new Set("switch change speak talk use try in into to khuluma khulume sikhulume praat bua ka op".split(" "));
/** Words after a language name that make it a subject, not a request: "my English test". */
const SUBJECT_WORDS = new Set("test class teacher homework exam paper marks essay book lesson subject period mark".split(" "));

/**
 * The language the learner asks to talk in, if this line is a request for
 * one: a short line that is just the name ("isiZulu please"), or a name with
 * an asking word in the three words before it ("can we talk in Afrikaans").
 * Returns a short code (en, af, zu, tn) or the name of a language no line
 * speaks yet ("isiXhosa"), or null.
 */
export function requestedLanguage(text: string): string | null {
  const words = wordsOf(text);
  for (let i = 0; i < words.length; i++) {
    const hit = LANGUAGE_NAMES.find(([, re]) => re.test(words[i]));
    if (!hit) continue;
    if (SUBJECT_WORDS.has(words[i + 1] ?? "")) continue;
    const asked = words.slice(Math.max(0, i - 3), i).some((w) => ASK_WORDS.has(w));
    // "ngesiZulu" already means "in isiZulu".
    if (asked || words.length <= 3 || words[i].startsWith("nges")) return hit[0];
  }
  return null;
}

export interface LanguageFollowDeps {
  cfg: Config;
  store: CallStore;
  tools: ToolRunner;
  send?: (connectionId: string, message: string) => Promise<boolean>;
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
  const { cfg } = deps;
  const head = "(Kopallo note, not said by the learner:";
  const offer = () => choices(cfg).map((c) => languageName(cfg, c)).join(", ");

  /** The learner asked for a language by name: switch now, or say why not. */
  const followRequest = async (
    connectionId: string,
    state: CallState,
    st: { failed: string[] },
    current: string,
    mixing: boolean,
    asked: string,
  ): Promise<LanguageTurn> => {
    const nowName = languageName(cfg, current) ?? "English";
    const tipFor = (code: string) => (LANGUAGE_TIPS[code] ? ` ${LANGUAGE_TIPS[code]}` : "");
    const code = asked.length === 2 ? codeFor(cfg, asked as DetectedCode) : null;
    if (!code) {
      const name = asked.length === 2 ? (findLanguage({ af: "af-ZA", zu: "zu-ZA", tn: "tn-ZA" }[asked] ?? "")?.name ?? asked) : asked;
      deps.log("language_request_unavailable", { connectionId, asked: name });
      return {
        language: current,
        note: `${head} the learner asked to talk in ${name}, which this line can't speak yet (${list(notOnLine(cfg))} aren't available). Say so kindly in ${nowName}, and offer ${offer()}.${tipFor(current)})`,
      };
    }
    const name = languageName(cfg, code) ?? "English";
    if (st.failed.includes(code)) {
      return { language: current, note: `${head} the learner asked for ${name}, but the phone line couldn't switch to it earlier on this call. Say so kindly in ${nowName}, and carry on.${tipFor(current)})` };
    }
    if (code === current) {
      return { language: current, note: `${head} the learner asked for ${name}, and the call is already in ${name}${mixing ? ", mixing with English" : ""}. Reply in ${name}.${tipFor(current)})` };
    }
    // isiZulu and Afrikaans are asked for with mixed listening, so English maths words are still heard.
    const mix = code !== cfg.language && (findLanguage(code)?.mixable ?? false);
    const r = await deps.tools(connectionId, state, LANGUAGE_TOOL, { language: code, mix });
    if (r.isError) {
      return { language: current, note: `${head} the learner asked for ${name}, but the line couldn't switch just now. Say so kindly in ${nowName}, and carry on.${tipFor(current)})` };
    }
    deps.log("language_followed", { connectionId, to: code, mix, asked: true });
    return {
      language: code,
      note: `${head} the learner asked to talk in ${name}, so Kopallo has switched the call to ${name}. Reply only in ${name} from now on${mix ? ", keeping maths words in English if they do" : ""}.${tipFor(code)})`,
    };
  };

  return async (connectionId, state, learnerWords) => {
    if (!switchingOn(cfg)) return null;
    let st = await readLanguage(deps, connectionId);
    // The learner spoke again with no error since the last switch: it worked.
    st = await noteAccepted(deps, connectionId, st);
    let current = languageName(cfg, st.current) ? st.current : cfg.language;
    // "Mixing" is how the learner talks, not how Kopallo listens: isiZulu always listens for both.
    let mixing = st.blend && current !== cfg.language;
    const words = learnerWords.trim();
    // An explicit request comes first, and is never undone by the language it was said in.
    const asked = words ? requestedLanguage(words) : null;
    if (asked) return followRequest(connectionId, state, st, current, mixing, asked);
    const mixed = words ? detectMix(words) : null;
    const mixTarget = mixed ? codeFor(cfg, mixed) : null;
    let detected = words && !mixTarget ? detectLanguage(words) : null;
    if (!detected && !mixTarget && st.heard !== null && st.mix && wordsOf(words).length >= 2) {
      // Mixed listening: Twilio says which language it heard.
      const tag = await deps.store.getRecord(heardTagKey(connectionId), Math.floor(deps.now() / 1000));
      detected = tagLanguage(typeof tag?.lang === "string" ? tag.lang : null);
    }
    let target = detected ? codeFor(cfg, detected) : null;
    // While mixing, a line in only English or only the mixed language is still the same conversation,
    // unless it is a long line with no word of the other language at all: then they've gone back to English.
    const backToEnglish = mixing && target === cfg.language && isLongPureEnglish(words);
    if (mixing && !backToEnglish && (target === cfg.language || target === current)) target = null;
    let switched = false;
    const want = mixTarget && findLanguage(mixTarget)?.mixable ? mixTarget : null;
    if (want && !(want === current && mixing) && !st.failed.includes(want)) {
      const r = await deps.tools(connectionId, state, LANGUAGE_TOOL, { language: want, mix: true });
      if (!r.isError) {
        current = want;
        mixing = true;
        switched = true;
        deps.log("language_followed", { connectionId, to: want, mix: true });
      }
    } else if (target && target !== current && !st.failed.includes(target)) {
      const r = await deps.tools(connectionId, state, LANGUAGE_TOOL, { language: target });
      if (!r.isError) {
        current = target;
        mixing = false;
        switched = true;
        deps.log("language_followed", { connectionId, to: target });
      }
    }
    const name = languageName(cfg, current) ?? "English";
    const tip = LANGUAGE_TIPS[current] ? ` ${LANGUAGE_TIPS[current]}` : "";
    if (mixing) {
      const how = `Reply the way they talk: mostly ${name}, with English words where they use English, maths words especially. Keep sentences short and simple.${tip})`;
      return {
        language: current,
        note: switched
          ? `${head} the learner is mixing English and ${name}, so Kopallo is now listening for both, with a ${name} voice. ${how}`
          : `${head} the call is mixing English and ${name}, and Kopallo hears both. ${how}`,
      };
    }
    if (switched) {
      return { language: current, note: `${head} the learner's latest words are in ${name}, so Kopallo has switched the call to ${name}. Reply only in ${name}.${tip})` };
    }
    const refused = (mixTarget && st.failed.includes(mixTarget) ? mixTarget : null) ?? (target && st.failed.includes(target) ? target : null);
    if (refused) {
      return {
        language: current,
        note: `${head} the call is in ${name}. The learner's words look like ${languageName(cfg, refused) ?? "another language"}, but the phone line couldn't switch to it earlier on this call. Kindly carry on in ${name}.${tip})`,
      };
    }
    const other = detected && !target && !mixing ? (NOT_ON_LINE[detected] ?? (detected === "tn" ? "Setswana" : undefined)) : undefined;
    if (other) {
      const names = offer();
      return {
        language: current,
        note: `${head} the call is in ${name}. The learner's words look like ${other}, which this line can't speak yet. Kindly say so in ${name} and offer ${names}.${tip})`,
      };
    }
    return { language: current, note: `${head} the call is in ${name}. Reply only in ${name}.${tip})` };
  };
}

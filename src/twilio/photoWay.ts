import type { Config } from "../config";

/**
 * How a caller can send a photo of their working on this call.
 * - "text": they rang a number that takes MMS (a US or Canadian number).
 * - "web":  they called from the website button, which has a photo upload.
 * - "none": they rang a number that can't take photos, such as a South African one.
 */
export type PhotoWay = "text" | "web" | "none";

export function photoWayFor(cfg: Config, from: string, to: string): PhotoWay {
  if (cfg.maxPhotosPerCall === 0) return "none";
  if (from.startsWith("client:")) return "web";
  if (cfg.photoTextNumbers === null) return "text";
  return cfg.photoTextNumbers.includes(to.trim()) ? "text" : "none";
}

const GREETING_START = "Hi, it's Kopallo, your maths homework buddy!";
const GREETING_END = " What are you working on today?";

const GREETING_PHOTO: Record<PhotoWay, string> = {
  text: " You can text me a photo of your working while we talk.",
  web: " You can add a photo of your working on the page while we talk.",
  none: "",
};

/**
 * The spoken greeting: short and warm, ending on a question so the learner
 * knows it's their turn. `languageLine` comes from greetingLanguageLine().
 */
export function welcomeFor(way: PhotoWay, languageLine = ""): string {
  return GREETING_START + GREETING_PHOTO[way] + languageLine + GREETING_END;
}

const CALLBACK_START = "Hi, it's Kopallo, calling you back as you asked!";

/**
 * The greeting when Kopallo rings the learner back. `planned` is true when
 * they booked the call to carry on with something ("call me at 4 to finish
 * fractions"), so the greeting picks that up, and "quiz" when they booked a
 * quiz on what they got wrong, like the evening before a test.
 */
export function callbackWelcome(way: PhotoWay, planned: boolean | "quiz"): string {
  const photo = way === "text" ? GREETING_PHOTO.text : "";
  const end = planned === "quiz" ? " Ready for a quick quiz on what tripped you up?" : planned ? " Ready to pick up where we left off?" : GREETING_END;
  return CALLBACK_START + photo + end;
}

const NOTES: Record<PhotoWay, string> = {
  text: "(Kopallo note, not said by the learner: on this call the learner can text a photo of their working to the number they called.)",
  web: "(Kopallo note, not said by the learner: the learner is calling from the Kopallo website and can add a photo of their working on the page.)",
  none: "(Kopallo note, not said by the learner: photos can't be sent on this call, so the learner reads their working aloud.)",
};

/** The note the tutor gets with the learner's first words, so it never offers a photo route that this call lacks. */
export function photoNoteFor(way: PhotoWay): string {
  return NOTES[way];
}

import type { Config } from "../config";

/**
 * How a caller can send a photo of their working on this call.
 * - "text": a US or Canadian caller on a number that takes MMS.
 * - "web":  they called from the website button, which has a photo upload.
 * - "none": anyone else. A text from a South African phone to Kopallo's US
 *   number often never arrives (the first live test showed none in Twilio's
 *   log), so those callers read their working aloud instead.
 */
export type PhotoWay = "text" | "web" | "none";

export function photoWayFor(cfg: Config, from: string, to: string): PhotoWay {
  if (cfg.maxPhotosPerCall === 0) return "none";
  if (from.startsWith("client:")) return "web";
  if (!cfg.photoTextFrom.some((p) => from.startsWith(p))) return "none";
  if (cfg.photoTextNumbers === null) return "text";
  return cfg.photoTextNumbers.includes(to.trim()) ? "text" : "none";
}

// "AI" is said up front: Anthropic requires apps used by minors to tell users they're talking to an AI, not a person.
const GREETING_START = "Hi, it's Kopallo, your AI maths homework buddy!";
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

const CALLBACK_START = "Hi, it's Kopallo, your AI maths buddy, calling you back as you asked!";

/**
 * The greeting when Kopallo rings the learner back. `planned` is true when
 * they booked the call to carry on with something ("call me at 4 to finish
 * fractions"), so the greeting picks that up, and "quiz" when they booked a
 * quiz on what they got wrong, like the evening before a test.
 */
export function callbackWelcome(way: PhotoWay, planned: boolean | "quiz" | "check"): string {
  const photo = way === "text" && planned !== "check" ? GREETING_PHOTO.text : "";
  const end =
    planned === "check"
      ? " Time's up! Ready to go through your answers?"
      : planned === "quiz"
        ? " Ready for a quick quiz on what tripped you up?"
        : planned
          ? " Ready to pick up where we left off?"
          : GREETING_END;
  return CALLBACK_START + photo + end;
}

const NOTES: Record<PhotoWay, string> = {
  text: "(Kopallo note, not said by the learner: on this call the learner can text a photo of their working to the number they called.)",
  web: "(Kopallo note, not said by the learner: the learner is calling from the Kopallo website and can add a photo of their working on the page.)",
  none: "(Kopallo note, not said by the learner: photos can't be sent on this call. Never ask them to text or send a photo: ask them to tell you their working or the question in their own words, and work from what they say.)",
};

/** The note the tutor gets with the learner's first words, so it never offers a photo route that this call lacks. */
export function photoNoteFor(way: PhotoWay): string {
  return NOTES[way];
}

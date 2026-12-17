import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";

/**
 * Which tools a turn offers the free AI routes (Groq, Cerebras, OpenRouter).
 * Claude gets every tool on every turn, so its cached prefix stays the same.
 *
 * Every tool's description is sent with every request, and the free AI
 * tiers count those tokens against a small per-minute limit (Groq's free
 * models allow about 8,000 tokens a minute). Sending all the tools made
 * each request about 3,300 tokens before the conversation, so two or three
 * requests used up a model's minute, and the third request of a turn was
 * refused (live test 3: rate-limited on nearly every turn).
 *
 * So a turn offers check_working always, and another tool only when the
 * learner's words, or Kopallo's last reply, have a word that belongs to it:
 * "call me back tomorrow" offers book_callback; "Shall I file that?"
 * followed by "yes" offers file_report. A plain maths turn sends one tool.
 * The words are only matched here and never stored or logged.
 */

const PICK: [string, RegExp][] = [
  ["book_callback", /\b(?:call|ring|phone)\b.{0,12}\bback\b|\bcallback\b|\bcall me\b|\bremind|\btomorrow\b|\btonight\b|\blater\b|\bmonday|\btuesday|\bwednesday|\bthursday|\bfriday|\bsaturday|\bsunday|\bo'?clock\b|\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\bquiz\b/],
  ["cancel_callback", /\bcancel\b|\bstop\b.{0,10}\b(?:texts?|calls?|reminders?)\b|\bdon'?t call\b/],
  ["remember_for_next_time", /\bremember\b|\bnext time\b|\bstudy log\b|\blog\b|\bkeep (?:a |that |it )?(?:note|record)|\bsave\b|\bmistake/],
  ["add_to_study_log", /\bstudy log\b|\blog\b|\bkeep (?:a |that |it )?(?:note|record)|\bsave\b|\brecord\b/],
  ["read_study_log", /\bstudy log\b|\blog\b|\bworked on\b|\blast time\b|\bprogress\b|\bwhat (?:have|did) (?:i|we)\b/],
  ["forget_me", /\bforget\b|\bdelete\b|\berase\b|\bremove my\b/],
  ["text_recap", /\brecap\b|\bsummary\b|\bstudy (?:pack|plan)\b|\bplan\b|\bcalendar\b|\bdaily\b|\b(?:test|exam)s?\b|\btext (?:me|it)\b|\bsms\b|\blink\b/],
  ["file_report", /\bbull(?:y|ied|ies|ying)\b|\breport\b|\bhurt\b|\bhit(?:s|ting)?\b|\bteas(?:e|ed|ing)\b|\bunsafe\b|\bscared\b|\bafraid\b|\bthreat|\babuse|\bfight|\bfile (?:it|that)\b/],
  ["check_report", /\breference\b|\breport\b|\bread (?:my|it)\b/],
  ["switch_language", /\blanguage\b|\benglish\b|\bzulu\b|\bafrikaans\b|\bsetswana\b|\btswana\b|\bsotho\b|\bxhosa\b|\bswitch\b|\bpraat\b|\bkhuluma\b|\bbua\b/],
  ["teach_back", /\bteach\b|\bexplain (?:it )?back\b|\band then\b|\bfirst (?:i|you)\b|\bthen (?:i|you)\b/],
  ["past_paper", /\bpast (?:exam )?papers?\b|\bquestion papers?\b|\bexam papers?\b|\bterm [1-4]\b|\bterm (?:one|two|three|four)\b|\bmemo\b|\bmatric\b|\btrials?\b|\bpapers?\b/],
  ["set_timer", /\bminutes?\b|\bseconds?\b|\bmins?\b|\bgive me (?:some |a (?:bit|little|moment|sec(?:ond)?|minute) |more )?time\b|\blet me (?:think|try|work|do|figure)\b|\bhold on\b|\bwait\b|\bcall (?:me |you )?back\b|\bhang up\b/],
  ["practice_questions", /\bpractice\b|\bquestions\b|\bexercises?\b|\bproblems\b|\bsums\b|\btest me\b|\bquiz me\b|\banswers\b|\bmore like (?:this|that)\b|\btext them\b|\bread them\b|\bcalculus\b|\bderivatives?\b|\bdifferentiat|\btangents?\b|\bturning points?\b|\bstationary\b|\boptimi[sz]|\bfirst principles\b/],
  ["study_pdf", /\bpdf\b|\bstudy (?:material|notes|pack|guide)s?\b|\bnotes\b|\bworksheet\b|\brevision\b|\bmaterials?\b|\bharder\b|\beasier\b|\bmore on\b|\bfewer\b|\bless questions\b|\bfocus|\bcalculus\b|\blink\b/],
];

function plain(text: string): string {
  return text.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ");
}

/** The text of the newest assistant message. */
export function lastAssistantText(history: MessageParam[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content;
    return m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  }
  return "";
}

/**
 * The feature tools to offer this turn (check_working is always offered on
 * top). `extra` adds tools a Kopallo note for this turn needs, like
 * practice_questions on a check-back call.
 */
/** Drops Kopallo's own note lines, which name every feature and would offer every tool. */
export function withoutNotes(text: string): string {
  return text
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("(Kopallo note"))
    .join("\n");
}

export function pickTools(learnerWords: string, lastReply: string, extra: string[] = []): Set<string> {
  const said = plain(withoutNotes(learnerWords));
  const before = plain(lastReply);
  const out = new Set<string>(extra);
  for (const [name, re] of PICK) if (re.test(said) || re.test(before)) out.add(name);
  return out;
}

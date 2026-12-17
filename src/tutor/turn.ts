import type {
  ContentBlockParam,
  Message,
  MessageCreateParamsNonStreaming,
  MessageParam,
  ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages";
import type { CallState, CallStore } from "../store/types";
import { HistoryTooLargeError } from "../store/dynamo";
import { endSession, textToken } from "../twilio/messages";
import { CHECK_TOOL_NAME, SYSTEM_PROMPT, checkTool, readToolLines, runCheck } from "./prompt";
import { SpeechChunker } from "./speech";
import { cueNote, earlierLearnerLines, readCues } from "./cues";
import { earlierReplies, learnerRepeated, reasked } from "./repeats";
import { FEATURE_TOOLS, FEATURE_TOOL_NAMES, type ToolRunner } from "../features/tools";
import type { LanguageFollower } from "../features/languageFollow";
import type { FactKeeper } from "./callFacts";
import { cleanReply, stripSelfTalk } from "./selfTalk";
import { lastAssistantText, pickTools } from "./toolPick";
import { checkSpokenSteps, stepNote } from "./stepCheck";
import { tokenUse } from "../ai/usage";

/**
 * Streams one Claude reply. `onText` gets each piece of visible text as it
 * arrives; aborting `signal` stops the request (the promise then rejects).
 */
export type StreamFn = (
  params: MessageCreateParamsNonStreaming,
  onText: (delta: string) => void,
  signal: AbortSignal,
  /** Called once if the reply has to wait for a busy AI to free up, before any words. */
  onWait?: () => void,
  /**
   * The feature tools the free routes get this turn (check_working always goes).
   * Claude gets every tool on every turn, so its cached prefix stays the same.
   */
  freeRouteTools?: ReadonlySet<string>,
  /**
   * Called as soon as Claude starts writing a tool call, with the tool's name,
   * so a short "Let me check that." can go out while the tool's input is still
   * being written, rather than after it (live test 9: 2.1 s of silence).
   */
  onToolStart?: (name: string) => void,
) => Promise<Message>;

export interface TurnSettings {
  model: string;
  effort: "low" | "medium" | "high";
  thinking: "adaptive" | "disabled";
  eagerToolStreaming: boolean;
  maxCallSeconds: number;
  /** Read how the learner may feel from their words and give the tutor a hint. */
  moodCues: boolean;
  /** Put the first 120 characters heard and said in each turn_summary log (LOG_SPEECH=true, off by default). */
  logSpeech?: boolean;
}

/** A hint added to one message of the request only (never to the stored history). */
export interface RequestCue {
  index: number;
  text: string;
}

export interface TurnDeps {
  store: CallStore;
  /** Sends one WebSocket frame; resolves false when the call has gone. */
  send(connectionId: string, data: string): Promise<boolean>;
  stream: StreamFn;
  settings: TurnSettings;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Logs ids and outcomes only, never what anyone said. */
  log(event: string, detail?: Record<string, unknown>): void;
  /** Runs callback, memory and recap tools. Without it those tools answer that they aren't available. */
  tools?: ToolRunner;
  /** Switches the call to the learner's language before a reply and says which language to use. */
  followLanguage?: LanguageFollower;
  /** Keeps the learner's facts from this call (name, grade, topics, test day) and returns this turn's note. */
  keepFacts?: FactKeeper;
}

/**
 * "unavailable": every AI route was rate-limited or down, so Kopallo said it
 * would come back to the learner's words, kept them, and the caller starts a
 * short wait that answers them (a "busy" quiet job).
 */
export type TurnOutcome = "answered" | "superseded" | "gone" | "busy" | "empty" | "refused" | "error" | "unavailable" | "ended";

export const MAX_TOOL_ROUNDS = 4;
export const MAX_TOKENS = 2048;
const MAX_USER_TEXT = 10_000;
const MAX_CARRY_QUOTE = 1500;
const BUSY_WAIT_MS = 100;
const BUSY_WAIT_LIMIT_MS = 8000;
const WATCH_MS = 400;

export const FALLBACK_REFUSAL = "Sorry, I can't help with that one. Let's get back to your maths.";
export const FALLBACK_ERROR = "Sorry, I lost my train of thought there. Could you say that again?";
/**
 * Said when every AI route is busy (free per-minute limits). The learner's
 * words are kept, and Kopallo answers them a few seconds later without
 * being asked again. In live test 3 the learner heard FALLBACK_ERROR on
 * nearly every turn, which sounded like Kopallo kept forgetting them.
 */
export const BUSY_WORDS: Record<string, string> = {
  "af-ZA": "Jammer, ek is bietjie stadig nou. Gee my 'n paar sekondes, dan antwoord ek jou.",
  "zu-ZA": "Uxolo, ngihamba kancane manje. Ngipha imizuzwana embalwa, ngizokuphendula.",
};
export const BUSY_DEFAULT = "Sorry, I'm a bit slow right now. Give me a few seconds and I'll answer what you said.";
/** Starts the carry kept when the AI was busy, so the busy wait knows there is something to answer. */
export const BUSY_CARRY_HEAD = "(Kopallo note, not said by the learner: the AI was busy, so you haven't answered this yet.";

/**
 * Said when the AI is busy for a few seconds (a free per-minute limit) so the
 * learner hears that Kopallo is still there, in the call's language.
 */
export const HOLD_WORDS: Record<string, string> = {
  "af-ZA": "Net 'n oomblik. ",
  "zu-ZA": "Ngicela umzuzwana. ",
  "tn-ZA": "Ema motsotso. ",
};
export const HOLD_DEFAULT = "Give me a second. ";

/** Every note about a quiet line starts with this, so a turn that also has the learner's words can drop it. */
export const QUIET_NOTE_HEAD = "(Kopallo note, quiet line, not said by the learner:";

export function isQuietNote(text: string): boolean {
  return text.trimStart().startsWith(QUIET_NOTE_HEAD);
}

/** What the learner said in this turn's pending entries, without Kopallo's notes. */
export function learnerWords(pending: string[]): string {
  return pending.filter((p) => !p.trimStart().startsWith("(")).join(" ");
}

/**
 * Said while a tool runs when Claude didn't say what it was doing first, so
 * the learner hears the work happen, like a receptionist saying "let me just
 * book that" while they type, instead of silence.
 */
const WORKING_WORDS: Record<string, string> = {
  check_working: "One moment, I'm checking your working.",
  book_callback: "One moment, I'm booking that.",
  cancel_callback: "One moment, I'm cancelling that.",
  remember_for_next_time: "I'm writing that in your study log.",
  add_to_study_log: "I'm adding that to your study log.",
  read_study_log: "Let me pull up your study log.",
  forget_me: "One moment, I'm deleting your notes.",
  text_recap: "I'm putting your study pack together now.",
  file_report: "One moment, I'm filing your report.",
  check_report: "Let me look that report up.",
  switch_language: "One moment, I'm switching language.",
  teach_back: "Let me check each step you explained.",
  past_paper: "Let me find those past paper questions.",
  set_timer: "Sure. ",
  practice_questions: "Let me write and check those questions.",
  study_pdf: "I'm making your study PDF now.",
};

/**
 * Tools that one of Kopallo's own notes this turn needs on top of the learner's words.
 * Matches only the notes the call flows add, never the first note of a call, which names
 * every feature and would offer every tool.
 */
function extraToolsFor(userText: string): string[] {
  const out: string[] = [];
  if (/the learner asked for \d+ practice questions?/i.test(userText)) out.push("practice_questions");
  if (/Kopallo asked whether to text the \d+ practice questions/i.test(userText)) out.push("practice_questions");
  if (/Kopallo can call back within|book a call for later/i.test(userText)) out.push("book_callback", "set_timer");
  if (/the learner said yes to the study pack/i.test(userText)) out.push("text_recap");
  return out;
}

export function workingPhrase(toolNames: string[]): string {
  for (const n of toolNames) if (WORKING_WORDS[n]) return WORKING_WORDS[n];
  return "One moment.";
}

/** Reasons sent in the end message; the Connect action says goodbye for each. */
export const END_TIME_LIMIT = "time-limit";
export const END_HISTORY_FULL = "history-full";
export const END_QUIET = "quiet";
/** The handoff reason when the learner said goodbye and Kopallo hung up after its own goodbye. */
export const END_GOODBYE = "goodbye";

function quote(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > MAX_CARRY_QUOTE ? `${t.slice(0, MAX_CARRY_QUOTE)}...` : t;
}

/**
 * Starts the heard note when the learner talked over the spoken greeting,
 * which isn't in the history: the note then says so, instead of quoting a
 * "last reply" the tutor can't see.
 */
export const GREETING_CUT = "greeting:";

/** Everything the next reply has to answer, as one user message. */
export function buildUserText(state: Pick<CallState, "carry" | "heardNote" | "pending">): string {
  const parts: string[] = [];
  if (state.carry) parts.push(state.carry);
  if (state.heardNote.startsWith(GREETING_CUT)) {
    const heard = state.heardNote.slice(GREETING_CUT.length).trim();
    parts.push(
      `(Kopallo note, not said by the learner: the learner started talking during your spoken greeting${heard ? `, after hearing: "${quote(heard)}"` : ""}. Their words below are their first reply: answer them. Don't ask them to repeat unless the words really make no sense.)`,
    );
  } else if (state.heardNote) {
    parts.push(
      `(Kopallo note, not said by the learner: the learner started speaking while you were talking, so they only heard this much of your last reply: "${quote(state.heardNote)}". Answer what they said; don't repeat the rest unless they ask.)`,
    );
  }
  // A quiet-line note that arrived together with the learner's words is out of date: answer the words.
  const spoke = learnerWords(state.pending).trim() !== "";
  for (const p of state.pending) if (p.trim() && !(spoke && isQuietNote(p))) parts.push(p.trim());
  return parts.join("\n").slice(0, MAX_USER_TEXT);
}

export function buildParams(
  settings: Omit<TurnSettings, "moodCues">,
  stored: MessageParam[],
  allowTools: boolean,
  cue: RequestCue | null = null,
  /** The feature tools to offer (check_working always goes). Null offers every tool. */
  toolNames: ReadonlySet<string> | null = null,
): MessageCreateParamsNonStreaming {
  // A mood hint goes on a copy of this turn's learner message, in every tool
  // round of the turn, and is never saved with the call.
  const messages =
    cue && stored[cue.index]?.role === "user"
      ? stored.map((m, i) =>
          i === cue.index
            ? ({
                role: "user",
                // The hint goes after the learner's words, so everything before it
                // matches what the next turn sends and can be read from the cache.
                content: [
                  ...(typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content),
                  { type: "text" as const, text: cue.text },
                ],
              } as MessageParam)
            : m,
        )
      : stored;
  // The cache breakpoint goes on a copy of the newest message only, so the
  // stored history never changes and stays valid for preserved thinking.
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") throw new Error("The newest message must be the user's");
  const lastContent: ContentBlockParam[] =
    typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content];
  // The breakpoint goes before this turn's hint, which the next turn won't send.
  const at = cue && cue.index === messages.length - 1 && lastContent.length > 1 ? lastContent.length - 2 : lastContent.length - 1;
  const tail = lastContent[at];
  if (tail && (tail.type === "text" || tail.type === "tool_result")) {
    lastContent[at] = { ...tail, cache_control: { type: "ephemeral" } };
  }
  return {
    model: settings.model,
    max_tokens: MAX_TOKENS,
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    tools: [checkTool(settings.eagerToolStreaming), ...(toolNames ? FEATURE_TOOLS.filter((t) => toolNames.has(t.name)) : FEATURE_TOOLS)],
    tool_choice: allowTools ? { type: "auto" } : { type: "none" },
    thinking: settings.thinking === "disabled" ? { type: "disabled" } : { type: "adaptive" },
    output_config: { effort: settings.effort },
    messages: [...messages.slice(0, -1), { role: "user", content: lastContent }],
  };
}

async function toolResults(
  deps: TurnDeps,
  connectionId: string,
  state: CallState,
  message: Message,
): Promise<ToolResultBlockParam[]> {
  const out: ToolResultBlockParam[] = [];
  for (const block of message.content) {
    if (block.type !== "tool_use") continue;
    if (block.name === CHECK_TOOL_NAME) {
      const lines = readToolLines(block.input);
      out.push(
        lines
          ? { type: "tool_result", tool_use_id: block.id, content: runCheck(lines) }
          : {
              type: "tool_result",
              tool_use_id: block.id,
              is_error: true,
              content: 'INVALID_INPUT: give "lines" as 1 to 40 non-empty strings of at most 200 characters each.',
            },
      );
      continue;
    }
    if (!FEATURE_TOOL_NAMES.has(block.name)) {
      out.push({ type: "tool_result", tool_use_id: block.id, is_error: true, content: `Unknown tool ${block.name}.` });
      continue;
    }
    let answer: { content: string; isError?: boolean };
    try {
      answer = deps.tools
        ? await deps.tools(connectionId, state, block.name, block.input)
        : { content: "Not available on this call. Tell the learner this isn't possible here.", isError: true };
    } catch (err) {
      deps.log("tool_failed", { connectionId, tool: block.name, error: err instanceof Error ? err.name : "unknown" });
      answer = { content: "That didn't work just now. Say sorry and suggest trying again later.", isError: true };
    }
    out.push({ type: "tool_result", tool_use_id: block.id, content: answer.content, ...(answer.isError ? { is_error: true } : {}) });
  }
  return out;
}

/**
 * Runs one tutor turn: takes the call's lock if this turn is still the one
 * that should answer, streams Claude's reply to the caller phrase by phrase,
 * runs the maths checker when Claude asks, and saves the conversation.
 *
 * A newer prompt or an interruption makes another turn the active one. This
 * turn then stops speaking at once, keeps the stored history unchanged (it is
 * append-only) and leaves a note so the next turn knows what was cut off.
 */
export async function runTurn(deps: TurnDeps, connectionId: string, turnId: string, receivedAt?: number): Promise<TurnOutcome> {
  const { store, settings } = deps;
  const started = receivedAt ?? deps.now();

  let state: CallState;
  const waitStart = deps.now();
  for (;;) {
    const r = await store.acquire(connectionId, turnId, deps.now());
    if (r.status === "acquired") {
      state = r.state;
      break;
    }
    if (r.status !== "busy") return r.status;
    if (deps.now() - waitStart > BUSY_WAIT_LIMIT_MS) {
      deps.log("turn_busy_timeout", { connectionId });
      return "busy";
    }
    await deps.sleep(BUSY_WAIT_MS);
  }

  const userText = buildUserText(state);
  if (!userText) {
    await store.release(connectionId, turnId, {});
    return "empty";
  }

  if (deps.now() - state.startedAt > settings.maxCallSeconds * 1000) {
    await deps.send(connectionId, endSession(END_TIME_LIMIT));
    await store.release(connectionId, turnId, {});
    deps.log("call_time_limit", { connectionId });
    return "ended";
  }

  const messages: MessageParam[] = [...state.history, { role: "user", content: [{ type: "text", text: userText }] }];
  // Notes for this request only (never stored): the call's language and a mood hint.
  const said = learnerWords(state.pending);
  const notes: string[] = [];
  let language: string | null = null;
  if (deps.followLanguage) {
    try {
      const lang = await deps.followLanguage(connectionId, state, said);
      if (lang) {
        language = lang.language;
        notes.push(lang.note);
      }
    } catch (err) {
      deps.log("language_follow_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" });
    }
  }
  if (deps.keepFacts) {
    try {
      const note = await deps.keepFacts(connectionId, state, said);
      if (note) notes.push(note);
    } catch (err) {
      deps.log("call_facts_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" });
    }
  }
  if (settings.moodCues) {
    const before = earlierLearnerLines(state.history);
    // Only the learner's own words: Kopallo's notes (a photo, a quiet line) are left out.
    const note = cueNote(readCues(said, before), before);
    if (note) notes.push(note);
  }
  // Live test 6: "I had to repeat myself". Counted here (no words logged) so CloudWatch shows it.
  const repeatedAgo = learnerRepeated(said, earlierLearnerLines(state.history, 4));
  if (repeatedAgo !== null) deps.log("learner_repeated", { connectionId, turnsAgo: repeatedAgo, words: said.trim().split(/\s+/).length });
  // Every spoken step is checked in code against the problem, so a wrong step is never praised (live test 4).
  let stepsChecked = 0;
  let stepsWrong = 0;
  try {
    const steps = checkSpokenSteps(said, state.history);
    if (steps) {
      stepsChecked = steps.checked.length;
      stepsWrong = steps.checked.filter((c) => !c.ok).length;
      notes.push(stepNote(steps));
      deps.log("step_check", { connectionId, checked: stepsChecked, wrong: stepsWrong });
    }
  } catch (err) {
    deps.log("step_check_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" });
  }
  const cue: RequestCue | null = notes.length ? { index: state.history.length, text: notes.join("\n") } : null;
  // Only the tools this turn may need, so each request stays small (free per-minute token limits).
  const offered = pickTools(`${said} ${state.carry}`, lastAssistantText(state.history), extraToolsFor(userText));
  const toolsCalled: string[] = [];
  let route: string | null = null;
  // Tokens across this turn's rounds, as Claude counts them (0 when a free provider answered).
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const controller = new AbortController();
  const chunker = new SpeechChunker();
  let superseded = false;
  let gone = false;
  let spoken = "";
  let chain: Promise<void> = Promise.resolve();
  // Timings for the log (milliseconds, no content): how long until the caller
  // heard the first words, and how long the AI took to start answering.
  const lockedAt = deps.now();
  let firstWordsAt: number | null = null;
  let aiFirstTextMs: number | null = null;
  // When the first AI request went out, from the moment the learner's words arrived.
  let aiAskedMs: number | null = null;
  let firstPhraseChars: number | null = null;
  let rounds = 0;
  let held = false;
  // Why a turn stopped early: the caller talked over it, or more of their words came in.
  let stoppedBy: "caller_cut_in" | "more_words" | "unknown" | null = null;

  const stop = (why: "superseded" | "gone") => {
    if (why === "superseded") superseded = true;
    else gone = true;
    controller.abort();
  };

  // Every phrase checks, just before it goes out, that no newer turn exists.
  const speak = (phrase: string, last: boolean) => {
    chain = chain.then(async () => {
      if (superseded || gone) return;
      if (!(await store.isActive(connectionId, turnId))) return stop("superseded");
      if (!(await deps.send(connectionId, textToken(phrase, last)))) return stop("gone");
      if (firstWordsAt === null && phrase.trim()) {
        firstWordsAt = deps.now();
        firstPhraseChars = phrase.trim().length;
      }
      spoken += phrase;
    });
  };

  // While Claude is thinking or the checker runs nothing is sent, so a
  // watcher notices a newer turn and stops this one promptly.
  let watching = false;
  const watcher = setInterval(() => {
    if (watching || superseded || gone) return;
    watching = true;
    store
      .isActive(connectionId, turnId)
      .then((active) => {
        if (!active && !superseded && !gone) stop("superseded");
      })
      .catch(() => undefined)
      .finally(() => {
        watching = false;
      });
  }, WATCH_MS);

  let outcome: "answered" | "refused" | "error" | "unavailable" = "answered";
  try {
    for (let round = 0; ; round++) {
      // Every tool for Claude, every turn: a fixed tool list keeps the cached prefix the same.
      const params = buildParams(settings, messages, round < MAX_TOOL_ROUNDS, cue, null);
      let roundSpoke = false;
      let toolLineSaid = false;
      rounds = round + 1;
      const askedAt = deps.now();
      if (aiAskedMs === null) aiAskedMs = askedAt - started;
      const message = await deps.stream(
        params,
        (delta) => {
          if (round === 0 && aiFirstTextMs === null && delta.trim()) aiFirstTextMs = deps.now() - askedAt;
          for (const phrase of chunker.push(delta)) {
            const clean = stripSelfTalk(phrase);
            if (!clean.trim()) continue;
            speak(clean, false);
            roundSpoke = true;
          }
        },
        controller.signal,
        () => {
          // The AI is busy for a moment: say so once, rather than leave silence.
          if (held || spoken.trim() || roundSpoke) return;
          held = true;
          speak((language && HOLD_WORDS[language]) || HOLD_DEFAULT, false);
        },
        // The free routes still get only the tools this turn may need (their per-minute token limits).
        offered,
        (name) => {
          // Claude has started a tool call: say what's happening now, not after the call is written.
          if (toolLineSaid) return;
          toolLineSaid = true;
          const before = stripSelfTalk(chunker.flush() ?? "");
          if (before.trim()) speak(/\s$/.test(before) ? before : `${before} `, false);
          else if (!roundSpoke) speak(`${workingPhrase([name])} `, false);
          roundSpoke = true;
        },
      );

      route = typeof message.model === "string" ? message.model : route;
      const use = tokenUse(message);
      tokens.input += use.input;
      tokens.output += use.output;
      tokens.cacheRead += use.cacheRead;
      tokens.cacheWrite += use.cacheWrite;
      for (const b of message.content) if (b.type === "tool_use") toolsCalled.push(b.name);
      if (message.stop_reason === "refusal") {
        outcome = "refused";
        break;
      }
      const hasToolUse = message.content.some((b) => b.type === "tool_use");
      if (message.stop_reason === "max_tokens" && hasToolUse) {
        // A cut-off tool call can't be run or stored.
        outcome = "error";
        deps.log("turn_tool_input_cut_off", { connectionId });
        break;
      }
      messages.push({ role: "assistant", content: cleanReply(message.content) });
      if (message.stop_reason === "tool_use" && hasToolUse) {
        // The words before a tool call ("I'm booking that now") go out before
        // the tool runs, not after; with no words, a short line says what's happening.
        const before = stripSelfTalk(chunker.flush() ?? "");
        if (before.trim()) speak(/\s$/.test(before) ? before : `${before} `, false);
        else if (!roundSpoke && !toolLineSaid) {
          speak(`${workingPhrase(message.content.flatMap((b) => (b.type === "tool_use" ? [b.name] : [])))} `, false);
        }
        // Wait until those words have gone out, so the learner hears them first.
        await chain;
        messages.push({ role: "user", content: await toolResults(deps, connectionId, state, message) });
        continue;
      }
      break;
    }
  } catch (err) {
    if (!superseded && !gone) {
      // Every AI busy, before any words of this reply: keep the words and come back to them.
      outcome = err instanceof Error && err.name === "AiUnavailable" && !spoken.trim() ? "unavailable" : "error";
      deps.log("turn_model_error", { connectionId, error: err instanceof Error ? err.name : "unknown" });
    }
  } finally {
    clearInterval(watcher);
  }

  if (!superseded && !gone) {
    if (outcome === "answered") {
      speak(stripSelfTalk(chunker.flush() ?? ""), true);
    } else {
      chunker.flush();
      speak(
        outcome === "refused"
          ? FALLBACK_REFUSAL
          : outcome === "unavailable"
            ? (language && BUSY_WORDS[language]) || BUSY_DEFAULT
            : FALLBACK_ERROR,
        true,
      );
    }
  }
  await chain;

  if (superseded) {
    // "superseded" alone said nothing about why (live test 9): name it for the log.
    try {
      const now = await store.getCall(connectionId);
      const active = now?.activeTurn ?? "";
      stoppedBy = active.startsWith("interrupt-") ? "caller_cut_in" : active ? "more_words" : "unknown";
    } catch {
      stoppedBy = "unknown";
    }
  }
  const askedAgain = !superseded && !gone && reasked(spoken, earlierReplies(state.history));
  if (askedAgain) deps.log("kopallo_reasked", { connectionId });
  deps.log("turn_timing", {
    connectionId,
    outcome: gone ? "gone" : superseded ? "superseded" : outcome,
    ...(stoppedBy ? { stoppedBy } : {}),
    // How much of the reply had gone out when it stopped (characters, no words logged).
    ...(superseded ? { spokenChars: spoken.trim().length } : {}),
    waitMs: lockedAt - started,
    firstWordsMs: firstWordsAt === null ? null : firstWordsAt - started,
    aiAskedMs,
    aiFirstTextMs,
    firstPhraseChars,
    totalMs: deps.now() - started,
    rounds,
  });
  // One line per turn for CloudWatch: which AI answered, which tools were offered and called, how long the history is.
  deps.log("turn_summary", {
    connectionId,
    outcome: gone ? "gone" : superseded ? "superseded" : outcome,
    ...(stoppedBy ? { stoppedBy } : {}),
    route,
    rounds,
    // The tools the free routes (Groq, Cerebras, OpenRouter) got: picked per turn, so this list changes.
    toolsOffered: ["check_working", ...offered],
    // Claude always gets every tool (cached), so this number stays the same on every Claude turn.
    claudeTools: 1 + FEATURE_TOOLS.length,
    // The learner said much the same as a recent line, or Kopallo asked a question it already asked.
    learnerRepeated: repeatedAgo !== null,
    reasked: askedAgain,
    stepsChecked,
    stepsWrong,
    toolsCalled,
    historyStored: state.history.length,
    historySent: messages.length,
    language,
    heardWords: said.trim() ? said.trim().split(/\s+/).length : 0,
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheWrite,
    // Share of Claude's prompt read from the cache (billed at a tenth of the input price).
    ...(tokens.input + tokens.cacheRead + tokens.cacheWrite > 0
      ? { cachePct: Math.round((100 * tokens.cacheRead) / (tokens.input + tokens.cacheRead + tokens.cacheWrite)) }
      : {}),
    ...(settings.logSpeech ? { heard: said.slice(0, 120), said: spoken.slice(0, 120) } : {}),
  });

  if (gone) {
    deps.log("turn_call_gone", { connectionId });
    return "gone";
  }

  if (superseded) {
    // A quiet-line check-in that the learner talked over needs no follow-up: their words are answered next.
    if (!state.carry && !state.heardNote && state.pending.length > 0 && state.pending.every(isQuietNote)) {
      await store.release(connectionId, turnId, {});
      return "superseded";
    }
    const saidSoFar = spoken.trim()
      ? `You had started answering and had said: "${quote(spoken)}".`
      : "You had not said anything yet.";
    await store.release(connectionId, turnId, {
      carry: `(Kopallo note, not said by the learner: before your last reply finished, the learner said more. Your reply was to this:\n${quote(userText)}\n${saidSoFar} The earlier words and what comes next are one message from the learner, often one sentence split by a pause: answer them together, and never ask for anything in the earlier words again.)`,
    });
    return "superseded";
  }

  if (outcome === "refused") {
    await store.release(connectionId, turnId, {
      carry: `(Kopallo note, not said by the learner: you could not answer their last message, and they heard: "${FALLBACK_REFUSAL}")`,
    });
    deps.log("turn_refused", { connectionId });
    return "refused";
  }

  if (outcome === "unavailable") {
    await store.release(connectionId, turnId, {
      // Everything this turn had, kept whole (call notes included), so nothing they said is lost.
      carry: `${BUSY_CARRY_HEAD} You told them you'd answer in a few seconds. Answer it now, and don't ask them to say it again. It was:)\n${userText}`,
    });
    return "unavailable";
  }

  if (outcome === "error") {
    await store.release(connectionId, turnId, {
      carry: `(Kopallo note, not said by the learner: something went wrong answering this, and you asked them to say it again:\n${quote(userText)})`,
    });
    return "error";
  }

  try {
    await store.release(connectionId, turnId, { history: messages });
  } catch (err) {
    if (!(err instanceof HistoryTooLargeError)) throw err;
    deps.log("call_history_full", { connectionId });
    await store.release(connectionId, turnId, {});
    await deps.send(connectionId, endSession(END_HISTORY_FULL));
    return "ended";
  }
  return "answered";
}

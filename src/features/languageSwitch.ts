import type { Config } from "../config";
import type { CallStore } from "../store/types";
import { MULTI, findLanguage, languageMessage, transcriptionsFor } from "./languages";

/**
 * Switching the call's language, and what to do when Twilio refuses it.
 *
 * Twilio applies a ConversationRelay "language" message all at once or not
 * at all: when it refuses one (error 64107 and others), the call carries on
 * in the old language. It also closes the call after ten refused messages in
 * a row. So Kopallo:
 * - records the switch before it sends it, so an error that comes back
 *   straight away is matched to it;
 * - on a refusal, tries the next speech-to-text code for that language once
 *   (see transcriptionsFor), and only after that gives up;
 * - after giving up, never tries that language again on this call;
 * - logs which code was sent, which was refused and which was accepted. A
 *   switch counts as accepted when the learner's next words arrive at least
 *   ACCEPT_AFTER_MS after it with no error in between.
 */

/** The call's language record, kept for the length of the call. */
export const languageKey = (connectionId: string) => `lang#${connectionId}`;

/** How soon after a switch an error is taken to be about that switch. */
export const SWITCH_ERROR_WINDOW_MS = 30_000;
/** How long a switch must go without an error before it counts as accepted. */
export const ACCEPT_AFTER_MS = 4_000;

export interface LanguageState {
  /** The language the call is in, or is being switched to. */
  current: string;
  /** The language before the last switch, to go back to if it is refused. */
  previous: string;
  /** Whether the language before the last switch was listening in mixed mode. */
  previousMix: boolean;
  /** When the last switch was sent, in ms; 0 once it is settled. */
  at: number;
  /** The speech-to-text code sent with the last switch. */
  heard: string | null;
  /** The speech-to-text codes to try for the last switch, in order. */
  codes: string[];
  /** Which of those codes was sent last. */
  attempt: number;
  /** Whether the last switch listens in mixed mode. */
  mix: boolean;
  /** Sent, and not yet known to work. */
  pending: boolean;
  /** Languages Twilio refused on this call, so they aren't tried again. */
  failed: string[];
}

export interface SwitchDeps {
  cfg: Config;
  store: CallStore;
  send?: (connectionId: string, message: string) => Promise<boolean>;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
}

export function settled(cfg: Config): LanguageState {
  return { current: cfg.language, previous: cfg.language, previousMix: false, at: 0, heard: null, codes: [], attempt: 0, mix: false, pending: false, failed: [] };
}

export async function readLanguage(deps: Pick<SwitchDeps, "cfg" | "store" | "now">, connectionId: string): Promise<LanguageState> {
  const rec = await deps.store.getRecord(languageKey(connectionId), Math.floor(deps.now() / 1000));
  const base = settled(deps.cfg);
  if (!rec) return base;
  const str = (v: unknown, d: string) => (typeof v === "string" && v ? v : d);
  return {
    current: str(rec.current, base.current),
    previous: str(rec.previous, base.previous),
    previousMix: rec.previousMix === 1,
    at: typeof rec.at === "number" ? rec.at : 0,
    heard: typeof rec.heard === "string" && rec.heard ? rec.heard : null,
    codes: Array.isArray(rec.codes) ? rec.codes.filter((c): c is string => typeof c === "string") : [],
    attempt: typeof rec.attempt === "number" ? rec.attempt : 0,
    mix: rec.mix === 1,
    pending: rec.pending === 1,
    failed: Array.isArray(rec.failed) ? rec.failed.filter((f): f is string => typeof f === "string") : [],
  };
}

export async function writeLanguage(deps: Pick<SwitchDeps, "cfg" | "store" | "now">, connectionId: string, st: LanguageState): Promise<void> {
  const nowSec = Math.floor(deps.now() / 1000);
  // Records hold strings, numbers and string lists, so flags are kept as 0 or 1.
  const data = {
    current: st.current,
    previous: st.previous,
    previousMix: st.previousMix ? 1 : 0,
    at: st.at,
    heard: st.heard ?? "",
    codes: st.codes,
    attempt: st.attempt,
    mix: st.mix ? 1 : 0,
    pending: st.pending ? 1 : 0,
    failed: st.failed,
  };
  await deps.store.putRecord(languageKey(connectionId), data, nowSec + deps.cfg.maxCallSeconds + 600);
}

export type SwitchResult = "sent" | "already" | "refused-before" | "unavailable" | "ended";

/**
 * Sends a switch to `target`. With `mix`, a language that Deepgram's mixed
 * mode hears listens for English and that language together.
 */
export async function sendSwitch(deps: SwitchDeps, connectionId: string, target: string, mix = false): Promise<SwitchResult> {
  const { cfg } = deps;
  if (!deps.send) return "unavailable";
  const st = await readLanguage(deps, connectionId);
  const wantMix = mix && (findLanguage(target)?.mixable ?? false);
  if (target !== cfg.language && st.failed.includes(target)) return "refused-before";
  // Mixed listening also hears the language alone, so it never needs a switch to stop mixing.
  if (st.current === target && (st.mix || !wantMix)) return "already";
  const codes = transcriptionsFor(cfg, target, wantMix);
  const heard = codes[0];
  const message = heard ? languageMessage(cfg, target, heard) : null;
  if (!message) return "unavailable";
  const next: LanguageState = {
    current: target,
    previous: st.current,
    previousMix: st.mix,
    at: deps.now(),
    heard: target === cfg.language ? null : heard,
    codes: target === cfg.language ? [] : [...codes],
    attempt: 0,
    mix: heard === MULTI,
    pending: target !== cfg.language,
    failed: st.failed,
  };
  // Recorded before sending, so an error that comes straight back finds it.
  await writeLanguage(deps, connectionId, next);
  if (!(await deps.send(connectionId, message))) {
    await writeLanguage(deps, connectionId, st);
    return "ended";
  }
  deps.log("language_switch_sent", { connectionId, to: target, transcription: next.heard ?? target, attempt: 0 });
  return "sent";
}

/** What happened to a relay error. */
export type ErrorOutcome = "ignored" | "retried" | "undone";

const LANGUAGE_ERROR = /language|voice|transcription|tts|stt|provider|model/i;

/**
 * Handles an error message from Twilio. If it is about the switch just
 * sent, tries the language's next speech-to-text code once; when there is
 * none left, goes back to the language from before and marks this one as
 * refused for the rest of the call. The caller tells the learner on "undone".
 */
export async function handleSwitchError(deps: SwitchDeps, connectionId: string, description: string): Promise<ErrorOutcome> {
  const { cfg } = deps;
  if (!LANGUAGE_ERROR.test(description)) return "ignored";
  const st = await readLanguage(deps, connectionId);
  const now = deps.now();
  if (!st.at || now - st.at > SWITCH_ERROR_WINDOW_MS) return "ignored";
  const fallbacks = st.codes;
  const nextAttempt = st.attempt + 1;
  const nextCode = fallbacks[nextAttempt];
  if (deps.send && nextCode && st.current !== cfg.language) {
    const message = languageMessage(cfg, st.current, nextCode);
    if (message) {
      await writeLanguage(deps, connectionId, { ...st, at: now, heard: nextCode, attempt: nextAttempt, mix: nextCode === MULTI, pending: true });
      if (await deps.send(connectionId, message)) {
        deps.log("language_switch_retry", { connectionId, to: st.current, refused: st.heard, transcription: nextCode, attempt: nextAttempt });
        return "retried";
      }
      return "ignored";
    }
  }
  const failed = st.current === cfg.language || st.failed.includes(st.current) ? st.failed : [...st.failed, st.current];
  await writeLanguage(deps, connectionId, {
    current: st.previous,
    previous: st.previous,
    previousMix: st.previousMix,
    at: 0,
    heard: null,
    codes: [],
    attempt: 0,
    mix: st.previousMix,
    pending: false,
    failed,
  });
  deps.log("language_switch_failed", { connectionId, to: st.current, tried: fallbacks.slice(0, nextAttempt) });
  return "undone";
}

/**
 * Called when the learner's next words arrive. A pending switch with no error
 * for ACCEPT_AFTER_MS counts as accepted, and the code that worked is logged.
 */
export async function noteAccepted(deps: SwitchDeps, connectionId: string, st: LanguageState): Promise<LanguageState> {
  if (!st.pending || deps.now() - st.at < ACCEPT_AFTER_MS) return st;
  const next = { ...st, pending: false, at: 0 };
  await writeLanguage(deps, connectionId, next);
  deps.log("language_switch_accepted", { connectionId, to: st.current, transcription: st.heard, attempt: st.attempt });
  return next;
}

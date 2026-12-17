import type { Config } from "../config";
import { welcomeFor } from "./photoWay";

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function twimlDocument(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
}

/** The greeting for a call that can text photos. Use welcomeFor() for other calls. */
export const WELCOME = welcomeFor("text");

/** Words that help speech recognition hear maths the way learners say it. */
export const HINTS = [
  "Kopallo",
  "x squared",
  "x cubed",
  "square root",
  "equals",
  "factorise",
  "expand",
  "simplify",
  "quadratic",
  "fraction",
  "denominator",
  "numerator",
  "exponent",
  "brackets",
  "minus",
  "plus",
  "times",
  "divided by",
];

export interface RelayOptions {
  /** What the caller hears first. Defaults to WELCOME. */
  welcomeGreeting?: string;
  /** Values passed to the WebSocket in the setup message's customParameters. */
  parameters?: Record<string, string>;
}

/**
 * The TwiML that hands a call to ConversationRelay. Interruptions are on
 * ("any"), and backchannel sounds such as "mm-hmm" don't cut the tutor off.
 * Echo filtering is off unless ECHO_FILTER=true, because it can drop the
 * learner's first words when they repeat words from the greeting.
 *
 * Listening settings (attributes from
 * https://www.twilio.com/docs/voice/twiml/connect/conversationrelay):
 * - turnMinSilence (TURN_MIN_SILENCE_MS, default 700): silence that ends a
 *   turn. Twilio's 300 ms split learners who pause to think into two turns.
 * - interruptSensitivity (INTERRUPT_SENSITIVITY, default medium): how sure
 *   speech must be before it interrupts Kopallo. Twilio's default is high.
 * - turnDetection (TURN_DETECTION, off by default): semantic end of turn.
 */
export function conversationRelayTwiml(cfg: Config, opts: RelayOptions = {}): string {
  const attrs: Record<string, string> = {
    url: cfg.wsUrl,
    welcomeGreeting: opts.welcomeGreeting ?? WELCOME,
    welcomeGreetingInterruptible: "any",
    language: cfg.language,
    interruptible: "any",
    ignoreBackchannel: "true",
    echoPromptFiltering: cfg.echoFilter ? "true" : "false",
    hints: HINTS.join(","),
    turnMinSilence: String(cfg.turnMinSilenceMs),
    interruptSensitivity: cfg.interruptSensitivity,
  };
  if (cfg.turnDetection) attrs.turnDetection = "true";
  if (cfg.ttsProvider) attrs.ttsProvider = cfg.ttsProvider;
  if (cfg.voice) attrs.voice = cfg.voice;
  if (cfg.transcriptionProvider) attrs.transcriptionProvider = cfg.transcriptionProvider;
  if (cfg.speechModel) attrs.speechModel = cfg.speechModel;

  const attrText = Object.entries(attrs)
    .map(([k, v]) => `${k}="${escapeXml(v)}"`)
    .join(" ");
  const params = Object.entries(opts.parameters ?? {})
    .map(([k, v]) => `<Parameter name="${escapeXml(k)}" value="${escapeXml(v)}"/>`)
    .join("");
  const action = escapeXml(`${cfg.publicBaseUrl}/connect-action`);
  return twimlDocument(`<Connect action="${action}"><ConversationRelay ${attrText}>${params}</ConversationRelay></Connect>`);
}

export function sayAndHangUp(text: string): string {
  return twimlDocument(`<Say>${escapeXml(text)}</Say><Hangup/>`);
}

export function emptyTwiml(): string {
  return twimlDocument("");
}

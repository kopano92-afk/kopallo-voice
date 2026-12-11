/**
 * The messages ConversationRelay sends over the WebSocket, and the ones we
 * send back. Shapes follow Twilio's "WebSocket messages" reference.
 * Anything that doesn't match is dropped, never trusted.
 */

export interface SetupMessage {
  type: "setup";
  sessionId: string;
  accountSid: string;
  callSid: string;
  from: string;
  to: string;
  direction?: string;
  customParameters?: Record<string, string>;
  connectionType?: "initial" | "reconnect";
}

export interface PromptMessage {
  type: "prompt";
  voicePrompt: string;
  lang?: string;
  last: boolean;
}

export interface InterruptMessage {
  type: "interrupt";
  utteranceUntilInterrupt: string;
  durationUntilInterruptMs: number;
}

export interface DtmfMessage {
  type: "dtmf";
  digit: string;
}

export interface ErrorMessage {
  type: "error";
  description: string;
}

export type IncomingMessage = SetupMessage | PromptMessage | InterruptMessage | DtmfMessage | ErrorMessage;

const MAX_TEXT = 2000;

function str(v: unknown, max = MAX_TEXT): string | null {
  return typeof v === "string" ? v.slice(0, max) : null;
}

export function parseIncoming(body: string | null | undefined): IncomingMessage | null {
  if (!body || body.length > 64 * 1024) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  switch (m.type) {
    case "setup": {
      const sessionId = str(m.sessionId, 100);
      const accountSid = str(m.accountSid, 40);
      const callSid = str(m.callSid, 40);
      const from = str(m.from, 200) ?? "";
      const to = str(m.to, 200) ?? "";
      if (!sessionId || !accountSid || !callSid) return null;
      const customParameters: Record<string, string> = {};
      if (m.customParameters && typeof m.customParameters === "object") {
        for (const [k, v] of Object.entries(m.customParameters as Record<string, unknown>)) {
          const s = str(v, 200);
          if (s !== null) customParameters[k.slice(0, 50)] = s;
        }
      }
      return {
        type: "setup",
        sessionId,
        accountSid,
        callSid,
        from,
        to,
        direction: str(m.direction, 30) ?? undefined,
        customParameters,
        connectionType: m.connectionType === "reconnect" ? "reconnect" : "initial",
      };
    }
    case "prompt": {
      const voicePrompt = str(m.voicePrompt);
      if (voicePrompt === null) return null;
      return { type: "prompt", voicePrompt, lang: str(m.lang, 20) ?? undefined, last: m.last !== false };
    }
    case "interrupt":
      return {
        type: "interrupt",
        utteranceUntilInterrupt: str(m.utteranceUntilInterrupt) ?? "",
        durationUntilInterruptMs: typeof m.durationUntilInterruptMs === "number" ? m.durationUntilInterruptMs : 0,
      };
    case "dtmf":
      return typeof m.digit === "string" ? { type: "dtmf", digit: m.digit.slice(0, 1) } : null;
    case "error":
      return { type: "error", description: str(m.description, 500) ?? "" };
    default:
      return null;
  }
}

/** A piece of the tutor's reply for ConversationRelay to speak. */
export function textToken(token: string, last: boolean): string {
  return JSON.stringify({ type: "text", token, last });
}

/** Ends the ConversationRelay session; Twilio then calls the <Connect action> URL. */
export function endSession(reason: string): string {
  return JSON.stringify({ type: "end", handoffData: JSON.stringify({ reason }) });
}

import type { AppContext } from "../context";
import { END_GOODBYE, END_HISTORY_FULL, END_QUIET, END_TIME_LIMIT } from "../tutor/turn";
import { sayAndHangUp, twimlDocument } from "../twilio/twiml";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

export const GOODBYE_TIME =
  "We've reached the time limit for this call. Great work today, and call again any time. Goodbye!";
export const GOODBYE_FULL = "This call has gone on for a while, so let's start fresh. Please call again to carry on. Goodbye!";
export const GOODBYE_QUIET =
  "It's gone quiet, so I'll say goodbye for now. Call me back any time you want to carry on. Bye!";
export const GOODBYE_ERROR = "Sorry, Kopallo had a problem on this call. Please call again in a moment. Goodbye!";

function reasonOf(handoffData: string | undefined): string | null {
  if (!handoffData) return null;
  try {
    const parsed: unknown = JSON.parse(handoffData);
    const reason = (parsed as { reason?: unknown })?.reason;
    return typeof reason === "string" ? reason : null;
  } catch {
    return null;
  }
}

/**
 * Twilio calls this <Connect action> URL when the ConversationRelay session
 * ends: because the tutor sent an end message, or because of an error.
 */
export async function handleConnectAction(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const params = formParams(event);
  if (!verifyTwilioWebhook(ctx.cfg, event, params)) return forbidden();
  const reason = reasonOf(params.HandoffData);
  ctx.turn.log("session_ended", {
    callSid: params.CallSid ?? null,
    status: params.SessionStatus ?? null,
    reason,
    errorCode: params.ErrorCode ?? null,
  });
  if (reason === END_TIME_LIMIT) return xml(sayAndHangUp(GOODBYE_TIME));
  if (reason === END_HISTORY_FULL) return xml(sayAndHangUp(GOODBYE_FULL));
  if (reason === END_QUIET) return xml(sayAndHangUp(GOODBYE_QUIET));
  // The learner said goodbye and Kopallo has already said its own, in the call's language and voice.
  if (reason === END_GOODBYE) return xml(twimlDocument("<Hangup/>"));
  if (params.SessionStatus === "failed" || params.ErrorCode) return xml(sayAndHangUp(GOODBYE_ERROR));
  return xml(twimlDocument("<Hangup/>"));
}

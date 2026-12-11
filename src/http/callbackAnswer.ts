import type { AppContext } from "../context";
import { photoWayFor } from "../twilio/photoWay";
import { conversationRelayTwiml, twimlDocument } from "../twilio/twiml";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

export const CALLBACK_GREETING_START = "Hi, it's Kopallo, calling you back as you asked. Read me a maths question and your working, line by line, and I'll check each step with you.";

const MACHINE = new Set(["machine_start", "machine_end_beep", "machine_end_silence", "machine_end_other", "fax"]);

/**
 * Twilio asks this what to do when a learner picks up a callback. If an
 * answering machine picked up, Kopallo hangs up (no tutoring a voicemail
 * box for fifteen minutes); otherwise the call goes to ConversationRelay.
 */
export async function handleCallbackAnswer(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg } = ctx;
  const params = formParams(event);
  if (!verifyTwilioWebhook(cfg, event, params)) return forbidden();
  if (params.Direction !== "outbound-api" || !cfg.callbackLines.includes(params.From ?? "")) {
    return xml(twimlDocument("<Hangup/>"));
  }
  if (MACHINE.has(params.AnsweredBy ?? "")) {
    ctx.turn.log("callback_machine", { callSid: params.CallSid ?? null });
    return xml(twimlDocument("<Hangup/>"));
  }
  const way = photoWayFor(cfg, params.To ?? "", params.From ?? "");
  const photo = way === "text" ? " You can also text a photo of your working to this number while we talk." : "";
  ctx.turn.log("callback_answered", { callSid: params.CallSid ?? null });
  return xml(conversationRelayTwiml(cfg, { welcomeGreeting: CALLBACK_GREETING_START + photo }));
}

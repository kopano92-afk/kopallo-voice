import type { AppContext } from "../context";
import { callbackWelcome, photoWayFor } from "../twilio/photoWay";
import { callerKey } from "../callerKey";
import { plannedTopic, topicKey } from "../features/callbacks";
import { conversationRelayTwiml, twimlDocument } from "../twilio/twiml";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

const MACHINE = new Set(["machine_start", "machine_end_beep", "machine_end_silence", "machine_end_other", "fax"]);

/**
 * Twilio asks this what to do when a learner picks up a callback. If an
 * answering machine picked up, Kopallo hangs up (no tutoring a voicemail
 * box for fifteen minutes); otherwise the call goes to ConversationRelay.
 */
export async function handleCallbackAnswer(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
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
  // A study-buddy call the learner booked to carry on with something.
  const nowSec = Math.floor(ctx.turn.now() / 1000);
  const record = await store.getRecord(topicKey(callerKey(cfg.callerHashSecret, params.To ?? "")), nowSec);
  const planned = plannedTopic(record, ctx.turn.now()) !== null;
  ctx.turn.log("callback_answered", { callSid: params.CallSid ?? null, planned });
  return xml(conversationRelayTwiml(cfg, { welcomeGreeting: callbackWelcome(way, planned) }));
}

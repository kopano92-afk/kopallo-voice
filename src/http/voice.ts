import type { AppContext } from "../context";
import { callerKey, dayKey, endOfDayPlus } from "../callerKey";
import { conversationRelayTwiml, sayAndHangUp } from "../twilio/twiml";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

export const DAILY_LIMIT_MESSAGE =
  "Hi, it's Kopallo. You've reached today's limit of calls from this number. Please call again tomorrow. Goodbye!";
export const WEB_LIMIT_MESSAGE = "Hi, it's Kopallo. The web line is full for today. Please try again tomorrow. Goodbye!";

/**
 * Twilio calls this when someone rings the number, or when the browser
 * button starts a call through the TwiML App. It hands the call to
 * ConversationRelay, after a daily limit per caller.
 */
export async function handleVoice(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  const params = formParams(event);
  if (!verifyTwilioWebhook(cfg, event, params)) return forbidden();

  const now = ctx.turn.now();
  const from = params.From ?? "";
  const expires = endOfDayPlus(now);
  if (from.startsWith("client:")) {
    const ok = await store.countWithin(`webcalls#${dayKey(now)}`, cfg.maxWebCallsPerDay, expires);
    if (!ok) return xml(sayAndHangUp(WEB_LIMIT_MESSAGE));
  } else {
    const key = callerKey(cfg.callerHashSecret, from || "unknown");
    const ok = await store.countWithin(`calls#${key}#${dayKey(now)}`, cfg.maxCallsPerCallerPerDay, expires);
    if (!ok) return xml(sayAndHangUp(DAILY_LIMIT_MESSAGE));
  }
  ctx.turn.log("call_started", { callSid: params.CallSid ?? null, web: from.startsWith("client:") });
  return xml(conversationRelayTwiml(cfg));
}

import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { emptyTwiml } from "../twilio/twiml";
import { isImageType, isOurTwilioMediaUrl } from "../tutor/vision";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

const PHOTO_COUNTER_SECONDS = 3 * 60 * 60;

/**
 * Twilio calls this when a text or photo arrives at the number. A photo
 * from someone who is on a call right now is read and talked through on
 * that call. Nothing is ever texted back (no SMS costs, no sender rules).
 *
 * Twilio wants an answer within 15 seconds, so the slow work runs in a
 * separate, asynchronous run of this function.
 */
export async function handleSms(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  const params = formParams(event);
  if (!verifyTwilioWebhook(cfg, event, params)) return forbidden();

  const from = params.From ?? "";
  if (!from) return xml(emptyTwiml());
  const connectionId = await store.findConnectionForCaller(callerKey(cfg.callerHashSecret, from));
  if (!connectionId) return xml(emptyTwiml());

  const count = Math.min(Number.parseInt(params.NumMedia ?? "0", 10) || 0, 10);
  let mediaUrl: string | null = null;
  for (let i = 0; i < count; i++) {
    const url = params[`MediaUrl${i}`];
    if (url && isImageType(params[`MediaContentType${i}`]) && isOurTwilioMediaUrl(url, cfg.twilioAccountSid)) {
      mediaUrl = url;
      break;
    }
  }
  if (!mediaUrl) return xml(emptyTwiml());

  const expires = Math.floor(ctx.turn.now() / 1000) + PHOTO_COUNTER_SECONDS;
  const allowed = await store.countWithin(`photos#${connectionId}`, cfg.maxPhotosPerCall, expires);
  await ctx.startJob(allowed ? { kind: "photo", connectionId, mediaUrl } : { kind: "photo-limit", connectionId });
  ctx.turn.log("photo_received", { allowed });
  return xml(emptyTwiml());
}

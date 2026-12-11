import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { answerText } from "../features/textBooking";
import { emptyTwiml, escapeXml, twimlDocument } from "../twilio/twiml";
import { isImageType, isOurTwilioMediaUrl } from "../tutor/vision";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

const PHOTO_COUNTER_SECONDS = 3 * 60 * 60;

/**
 * Twilio calls this when a text or photo arrives at the number.
 * - A photo from someone who is on a call right now is read and talked
 *   through on that call.
 * - Any other text can book a call ("call me in 10 minutes", "call me
 *   tomorrow at 4pm") or cancel one, and gets a short reply. That needs
 *   callbacks to be on; otherwise nothing is texted back.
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
  const count = Math.min(Number.parseInt(params.NumMedia ?? "0", 10) || 0, 10);
  if (!connectionId || count === 0) {
    const text = (params.Body ?? "").trim();
    if (!text) return xml(emptyTwiml());
    const reply = await answerText(ctx, from, params.To ?? "", text);
    return xml(reply ? twimlDocument(`<Message>${escapeXml(reply)}</Message>`) : emptyTwiml());
  }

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

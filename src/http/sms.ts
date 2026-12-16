import type { AppContext } from "../context";
import { callerKey, dayKey, endOfDayPlus } from "../callerKey";
import { callbacksOn, reachable } from "../features/reach";
import { answerText } from "../features/textBooking";
import { emptyTwiml, escapeXml, twimlDocument } from "../twilio/twiml";
import { isImageType, isOurTwilioMediaUrl } from "../tutor/vision";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

const PHOTO_COUNTER_SECONDS = 3 * 60 * 60;
/** How long a photo texted before a call waits for that call. */
export const PHOTO_WAIT_SECONDS = 30 * 60;
export const waitingPhotoKey = (key: string) => `photowait#${key}`;

export const PHOTO_WAITING_TEXT =
  "Got your photo. Call Kopallo in the next 30 minutes and I'll go through it with you.";

/** One short reply to a photo texted outside a call, within the daily text-reply limit. */
async function photoWaitingReplyAsync(ctx: AppContext, from: string, key: string): Promise<string> {
  const { cfg, store } = ctx;
  const now = ctx.turn.now();
  if (!reachable(from, cfg.callbackCountries) && !reachable(from, cfg.recapCountries)) return emptyTwiml();
  if (!(await store.countWithin(`textreplies#${key}#${dayKey(now)}`, cfg.maxTextRepliesPerCallerPerDay, endOfDayPlus(now)))) return emptyTwiml();
  const extra = callbacksOn(cfg) && reachable(from, cfg.callbackCountries) ? ' Or text "call me now" and I\'ll ring you.' : "";
  return twimlDocument(`<Message>${escapeXml(PHOTO_WAITING_TEXT + extra)}</Message>`);
}

/**
 * Twilio calls this when a text or photo arrives at the number.
 * - A photo from someone who is on a call right now is read and talked
 *   through on that call.
 * - A photo from someone who isn't on a call waits 30 minutes for their
 *   next call (or the call they text for), which starts by reading it.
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
  const key = callerKey(cfg.callerHashSecret, from);
  const connectionId = await store.findConnectionForCaller(key);
  const count = Math.min(Number.parseInt(params.NumMedia ?? "0", 10) || 0, 10);
  let mediaUrl: string | null = null;
  for (let i = 0; i < count; i++) {
    const url = params[`MediaUrl${i}`];
    if (url && isImageType(params[`MediaContentType${i}`]) && isOurTwilioMediaUrl(url, cfg.twilioAccountSid)) {
      mediaUrl = url;
      break;
    }
  }

  if (!connectionId || count === 0) {
    const text = (params.Body ?? "").trim();
    if (mediaUrl && !connectionId) {
      // No call yet: keep the photo for the learner's next call, which reads it out first.
      const nowSec = Math.floor(ctx.turn.now() / 1000);
      await store.putRecord(waitingPhotoKey(key), { mediaUrl }, nowSec + PHOTO_WAIT_SECONDS);
      ctx.turn.log("photo_waiting");
    }
    if (!text) return xml(mediaUrl && !connectionId ? await photoWaitingReplyAsync(ctx, from, key) : emptyTwiml());
    const reply = await answerText(ctx, from, params.To ?? "", text);
    return xml(reply ? twimlDocument(`<Message>${escapeXml(reply)}</Message>`) : emptyTwiml());
  }
  if (!mediaUrl) return xml(emptyTwiml());

  const expires = Math.floor(ctx.turn.now() / 1000) + PHOTO_COUNTER_SECONDS;
  const allowed = await store.countWithin(`photos#${connectionId}`, cfg.maxPhotosPerCall, expires);
  await ctx.startJob(allowed ? { kind: "photo", connectionId, mediaUrl } : { kind: "photo-limit", connectionId });
  ctx.turn.log("photo_received", { allowed });
  return xml(emptyTwiml());
}

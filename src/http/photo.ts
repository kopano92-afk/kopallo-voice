import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { talkThroughPhoto } from "../jobs/photo";
import { header } from "../twilio/signature";
import { MAX_IMAGE_BYTES, isImageType } from "../tutor/vision";
import { json, notFound, type HttpEvent, type HttpResult } from "./common";
import { browserCallingOn, corsHeaders, preflight } from "./cors";
import { verifyVoiceToken } from "./voiceToken";

const PHOTO_COUNTER_SECONDS = 3 * 60 * 60;

/**
 * POST /photo: the website sends a photo of the learner's working during a
 * browser call. It proves which call it is on with the same short-lived
 * voice token the call uses. (Texting a photo only works from US and
 * Canadian phones, so this is how learners elsewhere share their working.)
 *
 * The body is the raw image; Content-Type says which kind. The tutor talks
 * it through on the call, and the response comes once it has.
 */
export async function handlePhoto(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  if (!browserCallingOn(cfg)) return notFound();
  const cors = corsHeaders(cfg, event);
  const method = event.requestContext.http.method;
  if (method === "OPTIONS") return preflight(cors, "content-type, authorization");
  if (method !== "POST") return json(405, { error: "Use POST" }, cors);

  const auth = header(event.headers, "authorization") ?? "";
  const identity = auth.startsWith("Bearer ")
    ? verifyVoiceToken(auth.slice(7).trim(), {
        apiKeySid: cfg.twilioApiKeySid,
        apiKeySecret: cfg.twilioApiKeySecret,
        accountSid: cfg.twilioAccountSid,
        nowSeconds: Math.floor(ctx.turn.now() / 1000),
      })
    : null;
  if (!identity) return json(401, { error: "Start a call first." }, cors);

  const connectionId = await store.findConnectionForCaller(callerKey(cfg.callerHashSecret, `client:${identity}`));
  if (!connectionId) return json(409, { error: "You're not on a call right now." }, cors);

  const type = (header(event.headers, "content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!isImageType(type)) return json(415, { error: "Send a JPEG, PNG, GIF or WebP photo." }, cors);
  if (!event.body) return json(400, { error: "The photo is empty." }, cors);
  const bytes = event.isBase64Encoded ? Buffer.from(event.body, "base64") : Buffer.from(event.body, "binary");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    return json(413, { error: "Send a photo under 3.5 MB." }, cors);
  }

  const expires = Math.floor(ctx.turn.now() / 1000) + PHOTO_COUNTER_SECONDS;
  const allowed = await store.countWithin(`photos#${connectionId}`, cfg.maxPhotosPerCall, expires);
  const outcome = await talkThroughPhoto(
    ctx,
    connectionId,
    allowed ? () => ctx.readImage({ bytes: new Uint8Array(bytes), type }) : "limit",
  );
  if (outcome === "no-call") return json(409, { error: "You're not on a call right now." }, cors);
  return json(allowed ? 200 : 429, allowed ? { ok: true } : { error: "This call has reached its photo limit." }, cors);
}

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import AccessToken from "twilio/lib/jwt/AccessToken";
import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { header } from "../twilio/signature";
import { json, notFound, type HttpEvent, type HttpResult } from "./common";
import { browserCallingOn, corsHeaders, preflight } from "./cors";

export const TOKEN_TTL_SECONDS = 600;
const TOKENS_PER_IP_PER_HOUR = 20;

function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Gives the "Call Kopallo" button on the website a short-lived Twilio Voice
 * token. Only pages that send the access code get one, and each address is
 * limited, so the line can't be used to run up the bill. The token can only
 * place calls through the Kopallo TwiML App and can't receive calls.
 */
export async function handleToken(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  if (!browserCallingOn(cfg)) return notFound();
  const cors = corsHeaders(cfg, event);
  const method = event.requestContext.http.method;
  if (method === "OPTIONS") return preflight(cors, "content-type, x-kopallo-access");
  if (method !== "POST") return json(405, { error: "Use POST" }, cors);

  const now = ctx.turn.now();
  const ipKey = callerKey(cfg.callerHashSecret, `ip:${event.requestContext.http.sourceIp}`);
  const hour = new Date(now).toISOString().slice(0, 13);
  const withinLimit = await store.countWithin(
    `token#${ipKey}#${hour}`,
    TOKENS_PER_IP_PER_HOUR,
    Math.floor(now / 1000) + 2 * 3600,
  );
  if (!withinLimit) return json(429, { error: "Too many requests. Try again later." }, cors);

  const code = header(event.headers, "x-kopallo-access") ?? "";
  if (!sameSecret(code, cfg.tokenAccessCode)) return json(403, { error: "Wrong access code" }, cors);

  const identity = `web-${randomBytes(8).toString("hex")}`;
  const token = new AccessToken(cfg.twilioAccountSid, cfg.twilioApiKeySid, cfg.twilioApiKeySecret, {
    identity,
    ttl: TOKEN_TTL_SECONDS,
  });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: cfg.twimlAppSid, incomingAllow: false }));
  return json(200, { token: token.toJwt(), expiresIn: TOKEN_TTL_SECONDS }, cors);
}

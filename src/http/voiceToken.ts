import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Checks a Twilio Voice access token that our own /token endpoint issued
 * (HS256, signed with the API key secret) and returns the browser caller's
 * identity. Used so a page can send a photo to the call it is on.
 */
export function verifyVoiceToken(
  jwt: string,
  opts: { apiKeySid: string; apiKeySecret: string; accountSid: string; nowSeconds: number },
): string | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || jwt.length > 4096) return null;
  const [h, p, s] = parts;
  let header: Record<string, unknown>;
  let payload: Record<string, any>;
  try {
    header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;
  const expected = createHmac("sha256", opts.apiKeySecret).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (payload.iss !== opts.apiKeySid || payload.sub !== opts.accountSid) return null;
  if (typeof payload.exp !== "number" || payload.exp <= opts.nowSeconds) return null;
  const identity = payload.grants?.identity;
  return typeof identity === "string" && /^web-[0-9a-f]{16}$/.test(identity) ? identity : null;
}

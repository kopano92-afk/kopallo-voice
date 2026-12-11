import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Twilio signs every webhook, and the WebSocket handshake ConversationRelay
 * opens, with the account's auth token: HMAC-SHA1 over the full URL it called
 * plus each POST parameter's name and value, sorted by name, in base64.
 *
 * For the WebSocket the URL is the wss:// address given in the TwiML, and
 * there are no POST parameters. A request without a valid signature is
 * refused, so no one else can drive the tutor or run up the bill.
 *
 * Same algorithm as kopallo/src/server/phone/twilio.ts in the main repo.
 */
export function validTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | null | undefined,
): boolean {
  if (!signature || !authToken) return false;
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  const expected = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Finds a header whatever its case: API Gateway and Function URLs differ. */
export function header(headers: Record<string, string | undefined> | null | undefined, name: string): string | null {
  if (!headers) return null;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === want && typeof v === "string") return v;
  }
  return null;
}

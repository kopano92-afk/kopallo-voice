import { createHash, timingSafeEqual } from "node:crypto";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import type { Config } from "../config";
import { header, validTwilioSignature } from "../twilio/signature";

export type HttpEvent = APIGatewayProxyEventV2;
export type HttpResult = APIGatewayProxyStructuredResultV2;

const MAX_BODY = 64 * 1024;

export function rawBody(event: HttpEvent): string {
  if (!event.body) return "";
  const body = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  return body.length > MAX_BODY ? "" : body;
}

/** Parses an application/x-www-form-urlencoded body, as Twilio sends it. */
export function formParams(event: HttpEvent): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(rawBody(event))) out[k] = v;
  return out;
}

/**
 * Checks X-Twilio-Signature. Twilio signs the exact URL set in the Console,
 * which is PUBLIC_BASE_URL plus the path (and any query string).
 */
export function verifyTwilioWebhook(cfg: Config, event: HttpEvent, params: Record<string, string>): boolean {
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  const url = `${cfg.publicBaseUrl}${event.rawPath}${query}`;
  const ok = validTwilioSignature(cfg.twilioAuthToken, url, params, header(event.headers, "x-twilio-signature"));
  return ok && params.AccountSid === cfg.twilioAccountSid;
}

export function xml(body: string, status = 200): HttpResult {
  return { statusCode: status, headers: { "content-type": "text/xml; charset=utf-8" }, body };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResult {
  return {
    statusCode: status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
    body: JSON.stringify(body),
  };
}

export function forbidden(): HttpResult {
  return { statusCode: 403, headers: { "content-type": "text/plain" }, body: "Forbidden" };
}

export function notFound(): HttpResult {
  return { statusCode: 404, headers: { "content-type": "text/plain" }, body: "Not found" };
}

/** Compares a secret the caller sent with ours in constant time. */
export function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

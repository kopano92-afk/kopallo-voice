import type { Config } from "../config";
import { header } from "../twilio/signature";
import type { HttpEvent, HttpResult } from "./common";

/** CORS for the website's calls: only ALLOWED_ORIGIN gets the allow header. */
export function corsHeaders(cfg: Config, event: HttpEvent): Record<string, string> {
  const origin = header(event.headers, "origin");
  return cfg.allowedOrigin && origin === cfg.allowedOrigin
    ? { "access-control-allow-origin": origin, vary: "Origin" }
    : { vary: "Origin" };
}

export function preflight(cors: Record<string, string>, allowHeaders: string): HttpResult {
  return {
    statusCode: 204,
    headers: {
      ...cors,
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": allowHeaders,
      "access-control-max-age": "600",
    },
  };
}

/** True when browser calling is fully set up. */
export function browserCallingOn(cfg: Config): cfg is Config & {
  twilioApiKeySid: string;
  twilioApiKeySecret: string;
  twimlAppSid: string;
  tokenAccessCode: string;
} {
  return Boolean(cfg.twilioApiKeySid && cfg.twilioApiKeySecret && cfg.twimlAppSid && cfg.tokenAccessCode);
}

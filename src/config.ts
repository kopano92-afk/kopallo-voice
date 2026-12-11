/**
 * Reads every setting from environment variables, once, and fails loudly
 * when a required one is missing. No secret is ever written in code.
 */

export interface Config {
  /** Twilio account that owns the phone number (starts with AC). */
  twilioAccountSid: string;
  /** Twilio auth token: signs every webhook and WebSocket handshake. */
  twilioAuthToken: string;
  /** Public HTTPS base of the Lambda Function URL, no trailing slash. */
  publicBaseUrl: string;
  /** wss:// URL of the API Gateway WebSocket stage, exactly as Twilio is told to open it. */
  wsUrl: string;
  /** DynamoDB table that holds live call state. */
  table: string;
  /** Secret used to turn phone numbers into keys, so no number is stored in clear. */
  callerHashSecret: string;
  /** Bedrock inference profile ID for Claude. */
  model: string;
  effort: "low" | "medium" | "high";
  thinking: "adaptive" | "disabled";
  eagerToolStreaming: boolean;
  /** TTS/STT settings for ConversationRelay. */
  language: string;
  ttsProvider: string | null;
  voice: string | null;
  transcriptionProvider: string | null;
  speechModel: string | null;
  /** Limits that keep the line safe and the bill small. */
  maxCallSeconds: number;
  maxCallsPerCallerPerDay: number;
  maxWebCallsPerDay: number;
  maxPhotosPerCall: number;
  /**
   * Numbers (E.164, like +15551234567) whose callers can text photos.
   * null means every number can, which is right for US and Canadian numbers.
   * List only the US number when a South African number shares the Lambda.
   */
  photoTextNumbers: string[] | null;
  /** Browser calling (Twilio Voice JS SDK). All four must be set to turn it on. */
  twilioApiKeySid: string | null;
  twilioApiKeySecret: string | null;
  twimlAppSid: string | null;
  tokenAccessCode: string | null;
  allowedOrigin: string | null;
  /** This function's own name, for handing slow photo work to a second run. */
  functionName: string | null;
}

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

function optional(name: string): string | null {
  const v = process.env[name]?.trim();
  return v ? v : null;
}

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = optional(name);
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function numberList(name: string): string[] | null {
  const raw = optional(name);
  if (raw === null) return null;
  const list = raw.split(",").map((n) => n.trim()).filter(Boolean);
  for (const n of list) {
    if (!/^\+[1-9][0-9]{6,14}$/.test(n)) throw new Error(`${name} must be phone numbers like +15551234567, separated by commas`);
  }
  return list;
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = optional(name);
  if (raw === null) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
  }
  return raw as T;
}

export function loadConfig(): Config {
  const publicBaseUrl = required("PUBLIC_BASE_URL").replace(/\/+$/, "");
  if (!publicBaseUrl.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must start with https://");
  const wsUrl = required("WS_URL").replace(/\/+$/, "");
  if (!wsUrl.startsWith("wss://")) throw new Error("WS_URL must start with wss://");
  if (wsUrl.includes("?")) throw new Error("WS_URL must not carry a query string");
  const accountSid = required("TWILIO_ACCOUNT_SID");
  if (!/^AC[0-9a-f]{32}$/.test(accountSid)) throw new Error("TWILIO_ACCOUNT_SID does not look like an Account SID");
  const hashSecret = required("CALLER_HASH_SECRET");
  if (hashSecret.length < 32) throw new Error("CALLER_HASH_SECRET must be at least 32 characters");

  return {
    twilioAccountSid: accountSid,
    twilioAuthToken: required("TWILIO_AUTH_TOKEN"),
    publicBaseUrl,
    wsUrl,
    table: required("TABLE_NAME"),
    callerHashSecret: hashSecret,
    model: optional("CLAUDE_MODEL") ?? "us.anthropic.claude-haiku-5-5",
    effort: oneOf("CLAUDE_EFFORT", ["low", "medium", "high"] as const, "low"),
    thinking: oneOf("CLAUDE_THINKING", ["adaptive", "disabled"] as const, "adaptive"),
    eagerToolStreaming: (optional("EAGER_TOOL_STREAMING") ?? "true") === "true",
    language: optional("LANGUAGE") ?? "en-US",
    ttsProvider: optional("TTS_PROVIDER"),
    voice: optional("TTS_VOICE"),
    transcriptionProvider: optional("TRANSCRIPTION_PROVIDER"),
    speechModel: optional("SPEECH_MODEL"),
    maxCallSeconds: int("MAX_CALL_SECONDS", 900, 60, 3600),
    maxCallsPerCallerPerDay: int("MAX_CALLS_PER_CALLER_PER_DAY", 10, 1, 500),
    maxWebCallsPerDay: int("MAX_WEB_CALLS_PER_DAY", 50, 0, 5000),
    maxPhotosPerCall: int("MAX_PHOTOS_PER_CALL", 5, 0, 50),
    photoTextNumbers: numberList("PHOTO_TEXT_NUMBERS"),
    twilioApiKeySid: optional("TWILIO_API_KEY_SID"),
    twilioApiKeySecret: optional("TWILIO_API_KEY_SECRET"),
    twimlAppSid: optional("TWIML_APP_SID"),
    tokenAccessCode: optional("TOKEN_ACCESS_CODE"),
    allowedOrigin: optional("ALLOWED_ORIGIN"),
    functionName: optional("AWS_LAMBDA_FUNCTION_NAME"),
  };
}

let cached: Config | null = null;

export function config(): Config {
  cached ??= loadConfig();
  return cached;
}

/** HTTPS endpoint that API Gateway's PostToConnection calls use, derived from WS_URL. */
export function callbackEndpoint(wsUrl: string): string {
  return wsUrl.replace(/^wss:\/\//, "https://");
}

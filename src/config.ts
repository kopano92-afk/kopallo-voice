import { SWITCHABLE_LANGUAGES } from "./features/languages";
import { defaultRoutes, defaultVisionRoutes, parseRoutes, routeName, type AiRoute } from "./ai/routes";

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
  /** Bedrock inference profile ID for Claude, used only by a "bedrock" route. */
  model: string;
  /** Which AI answers the call, in order (provider and model). */
  aiRoutes: AiRoute[];
  /** Which AI reads photos and booking texts, in order. */
  aiVisionRoutes: AiRoute[];
  /** Anthropic API key from the Claude Console (starts sk-ant-). Makes Claude Haiku 5.5 the first route. */
  anthropicApiKey: string | null;
  /** Groq API key (free tier). Null leaves Groq out. */
  groqApiKey: string | null;
  /** Cerebras API key (free trial or pay as you go). Null leaves Cerebras out. */
  cerebrasApiKey: string | null;
  /** OpenRouter API key. Null leaves OpenRouter out. */
  openrouterApiKey: string | null;
  /** Lets OpenRouter send requests to model hosts that may keep or train on them. Off by default. */
  openrouterAllowTraining: boolean;
  /** Requests a day per route, so free limits fail over cleanly. 0 means no cap. */
  /** Requests a day to Claude through the API (paid), so prepaid credit can't drain unexpectedly. 0 = no cap. */
  claudeDailyCap: number;
  groqDailyCap: number;
  cerebrasDailyCap: number;
  openrouterDailyCap: number;
  bedrockDailyCap: number;
  /** Move on to the next route when one sends nothing for this long. */
  aiFirstTokenMs: number;
  /** Recent messages of a long call sent to Groq and OpenRouter (the call's first note always goes). */
  aiHistoryMessages: number;
  /** Most seconds a reply waits for a rate-limited AI to free up before saying sorry. */
  aiRateWaitSeconds: number;
  /**
   * Most tokens one Groq, Cerebras or OpenRouter reply may use. Free limits
   * count this against the per-minute token limit before the reply is
   * written, so it stays small: a spoken reply is a few sentences.
   */
  aiMaxTokens: number;
  /**
   * Logs the first 120 characters of what the learner said and what Kopallo
   * replied, in each turn's summary, for debugging a live test. Off by
   * default: learners are children, and their words stay out of logs.
   */
  logSpeech: boolean;
  effort: "low" | "medium" | "high";
  thinking: "adaptive" | "disabled";
  eagerToolStreaming: boolean;
  /** TTS/STT settings for ConversationRelay. */
  language: string;
  ttsProvider: string | null;
  voice: string | null;
  transcriptionProvider: string | null;
  speechModel: string | null;
  /**
   * Languages the learner can switch to mid-call (BCP 47 codes from the list
   * in src/features/languages.ts), besides `language`. Empty turns switching off.
   */
  extraLanguages: string[];
  /** ElevenLabs voice for the extra languages, as "voiceId-model" (the model must speak them). */
  languageVoice: string;
  /** Seconds of silence before Kopallo checks in. 0 turns silence handling off. */
  quietSeconds: number;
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
  /**
   * Country codes of callers who can text a photo to the number they called.
   * Texts from South African phones to a US number often never arrive, so
   * only US and Canadian callers (+1) are offered texting by default.
   */
  photoTextFrom: string[];
  /**
   * Listen for mixed languages from the start of each call (Deepgram's
   * "multi" mode), so Kopallo can hear isiZulu or Afrikaans and follow the
   * learner. If Twilio refuses it, the call carries on listening in English.
   */
  listenMixed: boolean;
  /** Browser calling (Twilio Voice JS SDK). All four must be set to turn it on. */
  twilioApiKeySid: string | null;
  twilioApiKeySecret: string | null;
  twimlAppSid: string | null;
  tokenAccessCode: string | null;
  allowedOrigin: string | null;
  /** This function's own name, for handing slow photo work to a second run. */
  functionName: string | null;

  /**
   * Callbacks. Our own numbers that may ring a learner back (E.164). Empty
   * turns off every callback: missed-call, voice-booked and text-booked.
   */
  callbackLines: string[];
  /** Lines that reject a call (so the learner pays nothing) and ring back. */
  missedCallLines: string[];
  callbackDelaySeconds: number;
  /** Country codes a callback may go to, like "+27" and "+1". */
  callbackCountries: string[];
  /** Time zone per country code, for booking times the learner says. */
  timeZones: { prefix: string; zone: string }[];
  /** Booked callbacks only between these hours, learner's time (24-hour). */
  callbackFirstHour: number;
  callbackLastHour: number;
  callbackMaxDaysAhead: number;
  maxCallbacksPerCallerPerDay: number;
  /** Hang-up-and-call-back checks ("I'll call you back in 4 minutes to mark them") per learner per day. */
  maxCheckBacksPerCallerPerDay: number;
  maxCallbacksPerDay: number;
  /** IAM role EventBridge Scheduler uses to start this function. */
  schedulerRoleArn: string | null;
  /** This function's ARN, the target of each scheduled callback. */
  callbackTargetArn: string | null;
  /** Hang up when an answering machine picks up a callback. */
  machineDetection: boolean;
  maxTextRepliesPerCallerPerDay: number;

  /** Gives the tutor a hint when the learner's words suggest how they feel (never stored). */
  moodCues: boolean;
  /**
   * ConversationRelay's echoPromptFiltering: drops words from the learner's
   * transcript that match what Kopallo just said. Off by default, because it
   * can strip a learner's first words when they repeat the greeting's words
   * ("I'm working on maths homework"). Turn it on only if the tutor keeps
   * hearing itself on speakerphone.
   */
  echoFilter: boolean;
  /**
   * ConversationRelay turnMinSilence: how many milliseconds of silence end the
   * learner's turn (Twilio allows 100 to 2000, default 300). 300 ms cuts a
   * learner who pauses mid-sentence into two turns, which made Kopallo answer
   * half a sentence and ask again. Default here 700.
   * https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
   */
  turnMinSilenceMs: number;
  /**
   * ConversationRelay interruptSensitivity: high, medium or low (Twilio's
   * default is high). "low requires more confident, longer speech before
   * triggering an interrupt", so noise and "mm" don't cut Kopallo off.
   * Default here medium.
   */
  interruptSensitivity: "high" | "medium" | "low";
  /**
   * ConversationRelay turnDetection (semantic end of turn). Off by default.
   * Twilio notes it "isn't PCI compliant or a HIPAA Eligible Service".
   * When on, eotThreshold sets how sure it must be (0.5 to 0.9, default 0.8).
   */
  turnDetection: boolean;

  /** Days a learner's mistake notes are kept, with their yes. 0 turns memory off. */
  memoryDays: number;

  /** Sender of the recap text: one of our numbers, or a sender name like "Kopallo". Null turns recaps off. */
  recapFrom: string | null;
  recapCountries: string[];
  maxRecapsPerCallerPerDay: number;

  /** Days an anonymous bullying report is kept. 0 turns reports off. */
  reportDays: number;
  /** Who reads the reports, in words Kopallo can say, like "your school's safety team". */
  reportReceiver: string;
  /** Code for the reviewer endpoint (/reports). Null turns that endpoint off. */
  reportReviewCode: string | null;
  /** Email address told about each new report (no details, only its number). Null sends no email. */
  reportNotifyEmail: string | null;
  /** Verified Amazon SES sender for that email. */
  reportFromEmail: string | null;
  maxReportsPerDay: number;
}

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

/**
 * Twilio's own en-US ElevenLabs voice on ElevenLabs' v4 model, which Twilio
 * recommends ("v4 reduces median inference latency to about 100ms"):
 * https://www.twilio.com/docs/voice/conversationrelay/voice-configuration
 * Without a model Twilio uses Flash 2 for en-US. ConversationRelay costs the
 * same $0.07 a minute whichever voice is used.
 */
export const DEFAULT_VOICE = "UgBBYS2sOqTuMpoF3BR0-v4";

/** TTS_VOICE, or the v4 default for English (US) on ElevenLabs. "default" leaves the voice to Twilio. */
function mainVoice(provider: string | null, language: string): string | null {
  const v = optional("TTS_VOICE");
  if (v === "default") return null;
  if (v) return v;
  return (provider === null || provider === "ElevenLabs") && language === "en-US" ? DEFAULT_VOICE : null;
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

function sensitivity(name: string, fallback: "high" | "medium" | "low"): "high" | "medium" | "low" {
  const raw = (optional(name) ?? fallback).toLowerCase();
  if (raw !== "high" && raw !== "medium" && raw !== "low") throw new Error(`${name} must be high, medium or low`);
  return raw;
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

function prefixList(name: string, fallback: string): string[] {
  const list = (optional(name) ?? fallback).split(",").map((p) => p.trim()).filter(Boolean);
  for (const p of list) {
    if (!/^\+[1-9][0-9]{0,3}$/.test(p)) throw new Error(`${name} must be country codes like +27,+1`);
  }
  return list;
}

function timeZoneList(name: string, fallback: string): { prefix: string; zone: string }[] {
  const out: { prefix: string; zone: string }[] = [];
  for (const pair of (optional(name) ?? fallback).split(",").map((p) => p.trim()).filter(Boolean)) {
    const [prefix, zone] = pair.split("=").map((p) => p.trim());
    if (!prefix || !/^\+[1-9][0-9]{0,3}$/.test(prefix) || !zone) throw new Error(`${name} must look like +27=Africa/Johannesburg,+1=America/New_York`);
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    } catch {
      throw new Error(`${name}: unknown time zone ${zone}`);
    }
    out.push({ prefix, zone });
  }
  if (out.length === 0) throw new Error(`${name} needs at least one entry`);
  // Longest code first, so +1 doesn't win over a longer code that starts with 1.
  return out.sort((a, b) => b.prefix.length - a.prefix.length);
}

function hours(name: string, fallback: string): [number, number] {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(optional(name) ?? fallback);
  const first = m ? Number(m[1]) : NaN;
  const last = m ? Number(m[2]) : NaN;
  if (!(first >= 0 && last <= 23 && first < last)) throw new Error(`${name} must look like 7-20 (first and last hour, 24-hour clock)`);
  return [first, last];
}

function sender(name: string): string | null {
  const v = optional(name);
  if (v === null) return null;
  if (/^\+[1-9][0-9]{6,14}$/.test(v) || /^(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11}$/.test(v)) return v;
  throw new Error(`${name} must be a phone number like +15551234567 or a sender name of up to 11 letters and digits`);
}

function email(name: string): string | null {
  const v = optional(name);
  if (v === null) return null;
  if (!/^[^\s@<>",;]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/.test(v)) throw new Error(`${name} must be one email address`);
  return v;
}

function plainWords(name: string, fallback: string, max: number): string {
  const v = optional(name) ?? fallback;
  if (v.length > max || !/^[A-Za-z0-9 '.,-]+$/.test(v)) throw new Error(`${name} must be plain words of up to ${max} characters`);
  return v;
}

function languageList(name: string, fallback: string): string[] {
  const raw = (optional(name) ?? fallback).trim();
  if (raw === "" || raw === "none") return [];
  const codes = raw.split(",").map((c) => c.trim()).filter(Boolean);
  for (const c of codes) {
    if (!SWITCHABLE_LANGUAGES.some((l) => l.code === c)) {
      throw new Error(`${name} can only list: ${SWITCHABLE_LANGUAGES.map((l) => l.code).join(", ")} (or none)`);
    }
  }
  return [...new Set(codes)];
}

function elevenLabsVoice(name: string, fallback: string): string {
  const v = optional(name) ?? fallback;
  if (!/^[A-Za-z0-9]{10,40}(-[a-z0-9_.]{1,20}){0,2}$/.test(v)) throw new Error(`${name} must look like an ElevenLabs voice, for example ${fallback}`);
  return v;
}

function apiKey(name: string): string | null {
  const v = optional(name);
  if (v === null) return null;
  if (!/^[A-Za-z0-9_\-.]{20,300}$/.test(v)) throw new Error(`${name} does not look like an API key`);
  return v;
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

  const callbackLines = numberList("CALLBACK_LINES") ?? [];
  const missedCallLines = numberList("MISSED_CALL_LINES") ?? [];
  for (const n of missedCallLines) {
    if (!callbackLines.includes(n)) throw new Error("Every number in MISSED_CALL_LINES must also be in CALLBACK_LINES");
  }
  const schedulerRoleArn = optional("SCHEDULER_ROLE_ARN");
  const callbackTargetArn = optional("CALLBACK_TARGET_ARN");
  if (callbackLines.length > 0) {
    if (!schedulerRoleArn?.startsWith("arn:aws:iam::")) throw new Error("SCHEDULER_ROLE_ARN must be set to an IAM role ARN when CALLBACK_LINES is set");
    if (!callbackTargetArn?.startsWith("arn:aws:lambda:")) throw new Error("CALLBACK_TARGET_ARN must be set to this function's ARN when CALLBACK_LINES is set");
  }
  const [callbackFirstHour, callbackLastHour] = hours("CALLBACK_HOURS", "7-20");
  const reportReviewCode = optional("REPORT_REVIEW_CODE");
  if (reportReviewCode !== null && reportReviewCode.length < 32) throw new Error("REPORT_REVIEW_CODE must be at least 32 characters");
  const reportNotifyEmail = email("REPORT_NOTIFY_EMAIL");
  const reportFromEmail = email("REPORT_FROM_EMAIL");
  if ((reportNotifyEmail === null) !== (reportFromEmail === null)) throw new Error("Set both REPORT_NOTIFY_EMAIL and REPORT_FROM_EMAIL, or neither");

  const model = optional("CLAUDE_MODEL") ?? "us.anthropic.claude-haiku-5-5";
  const anthropicApiKey = apiKey("ANTHROPIC_API_KEY");
  const groqApiKey = apiKey("GROQ_API_KEY");
  const cerebrasApiKey = apiKey("CEREBRAS_API_KEY");
  const openrouterApiKey = apiKey("OPENROUTER_API_KEY");
  const keys = { anthropic: anthropicApiKey !== null, groq: groqApiKey !== null, cerebras: cerebrasApiKey !== null, openrouter: openrouterApiKey !== null };
  const routesRaw = optional("AI_ROUTES");
  const visionRaw = optional("AI_VISION_ROUTES");
  const aiRoutes = routesRaw ? parseRoutes(routesRaw, "AI_ROUTES", model) : defaultRoutes(keys, model);
  const aiVisionRoutes = visionRaw ? parseRoutes(visionRaw, "AI_VISION_ROUTES", model) : defaultVisionRoutes(keys, model);
  for (const r of [...aiRoutes, ...aiVisionRoutes]) {
    if (r.provider === "anthropic" && !keys.anthropic) throw new Error(`${routeName(r)} needs ANTHROPIC_API_KEY`);
    if (r.provider === "groq" && !keys.groq) throw new Error(`${routeName(r)} needs GROQ_API_KEY`);
    if (r.provider === "cerebras" && !keys.cerebras) throw new Error(`${routeName(r)} needs CEREBRAS_API_KEY`);
    if (r.provider === "openrouter" && !keys.openrouter) throw new Error(`${routeName(r)} needs OPENROUTER_API_KEY`);
  }

  return {
    twilioAccountSid: accountSid,
    twilioAuthToken: required("TWILIO_AUTH_TOKEN"),
    publicBaseUrl,
    wsUrl,
    table: required("TABLE_NAME"),
    callerHashSecret: hashSecret,
    model,
    aiRoutes,
    aiVisionRoutes,
    anthropicApiKey,
    groqApiKey,
    cerebrasApiKey,
    openrouterApiKey,
    openrouterAllowTraining: (optional("OPENROUTER_ALLOW_TRAINING") ?? "false") === "true",
    // Claude through the API is paid: 1,000 requests a day is about $0.50 at most (see the README).
    claudeDailyCap: int("CLAUDE_DAILY_CAP", 1000, 0, 1_000_000),
    groqDailyCap: int("GROQ_DAILY_CAP", 900, 0, 1_000_000),
    cerebrasDailyCap: int("CEREBRAS_DAILY_CAP", 0, 0, 1_000_000),
    openrouterDailyCap: int("OPENROUTER_DAILY_CAP", 45, 0, 1_000_000),
    bedrockDailyCap: int("BEDROCK_DAILY_CAP", 0, 0, 1_000_000),
    aiFirstTokenMs: int("AI_FIRST_TOKEN_MS", 7000, 1000, 30000),
    aiHistoryMessages: int("AI_HISTORY_MESSAGES", 12, 4, 200),
    aiRateWaitSeconds: int("AI_RATE_WAIT_SECONDS", 12, 0, 30),
    aiMaxTokens: int("AI_MAX_TOKENS", 600, 256, 4096),
    logSpeech: (optional("LOG_SPEECH") ?? "false") === "true",
    effort: oneOf("CLAUDE_EFFORT", ["low", "medium", "high"] as const, "low"),
    thinking: oneOf("CLAUDE_THINKING", ["adaptive", "disabled"] as const, "adaptive"),
    eagerToolStreaming: (optional("EAGER_TOOL_STREAMING") ?? "true") === "true",
    language: optional("LANGUAGE") ?? "en-US",
    ttsProvider: optional("TTS_PROVIDER"),
    voice: mainVoice(optional("TTS_PROVIDER"), optional("LANGUAGE") ?? "en-US"),
    transcriptionProvider: optional("TRANSCRIPTION_PROVIDER"),
    speechModel: optional("SPEECH_MODEL"),
    extraLanguages: languageList("EXTRA_LANGUAGES", "af-ZA,zu-ZA"),
    languageVoice: elevenLabsVoice("LANGUAGE_VOICE", "ygiXC2Oa1BiHksD3WkJZ-v4"),
    quietSeconds: int("QUIET_SECONDS", 20, 0, 60),
    maxCallSeconds: int("MAX_CALL_SECONDS", 900, 60, 3600),
    maxCallsPerCallerPerDay: int("MAX_CALLS_PER_CALLER_PER_DAY", 10, 1, 500),
    maxWebCallsPerDay: int("MAX_WEB_CALLS_PER_DAY", 50, 0, 5000),
    maxPhotosPerCall: int("MAX_PHOTOS_PER_CALL", 5, 0, 50),
    photoTextNumbers: numberList("PHOTO_TEXT_NUMBERS"),
    photoTextFrom: prefixList("PHOTO_TEXT_FROM", "+1"),
    listenMixed: (optional("LISTEN_MIXED") ?? "true") === "true",
    twilioApiKeySid: optional("TWILIO_API_KEY_SID"),
    twilioApiKeySecret: optional("TWILIO_API_KEY_SECRET"),
    twimlAppSid: optional("TWIML_APP_SID"),
    tokenAccessCode: optional("TOKEN_ACCESS_CODE"),
    allowedOrigin: optional("ALLOWED_ORIGIN"),
    functionName: optional("AWS_LAMBDA_FUNCTION_NAME"),
    callbackLines,
    missedCallLines,
    callbackDelaySeconds: int("CALLBACK_DELAY_SECONDS", 300, 60, 3600),
    callbackCountries: prefixList("CALLBACK_COUNTRIES", "+27,+1"),
    timeZones: timeZoneList("TIME_ZONES", "+27=Africa/Johannesburg,+1=America/New_York"),
    callbackFirstHour,
    callbackLastHour,
    callbackMaxDaysAhead: int("CALLBACK_MAX_DAYS_AHEAD", 14, 1, 60),
    maxCallbacksPerCallerPerDay: int("MAX_CALLBACKS_PER_CALLER_PER_DAY", 3, 1, 50),
    maxCheckBacksPerCallerPerDay: int("MAX_CHECK_BACKS_PER_CALLER_PER_DAY", 6, 1, 50),
    maxCallbacksPerDay: int("MAX_CALLBACKS_PER_DAY", 50, 1, 5000),
    schedulerRoleArn,
    callbackTargetArn,
    machineDetection: (optional("CALLBACK_MACHINE_DETECTION") ?? "true") === "true",
    maxTextRepliesPerCallerPerDay: int("MAX_TEXT_REPLIES_PER_CALLER_PER_DAY", 5, 0, 50),
    memoryDays: int("MEMORY_DAYS", 30, 0, 365),
    moodCues: (optional("MOOD_CUES") ?? "true") !== "false",
    echoFilter: (optional("ECHO_FILTER") ?? "false") === "true",
    turnMinSilenceMs: int("TURN_MIN_SILENCE_MS", 700, 100, 2000),
    interruptSensitivity: sensitivity("INTERRUPT_SENSITIVITY", "medium"),
    turnDetection: (optional("TURN_DETECTION") ?? "false") === "true",
    recapFrom: sender("RECAP_FROM"),
    recapCountries: prefixList("RECAP_COUNTRIES", "+27,+1"),
    maxRecapsPerCallerPerDay: int("MAX_RECAPS_PER_CALLER_PER_DAY", 2, 1, 20),
    reportDays: int("REPORT_DAYS", 90, 0, 365),
    reportReceiver: plainWords("REPORT_RECEIVER", "an adult who looks after these reports", 80),
    reportReviewCode,
    reportNotifyEmail,
    reportFromEmail,
    maxReportsPerDay: int("MAX_REPORTS_PER_DAY", 100, 1, 10000),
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

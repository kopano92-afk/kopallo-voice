import { makeFactKeeper } from "../src/tutor/callFacts";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import type { Config } from "../src/config";
import type { AppContext, Job } from "../src/context";
import type { StreamFn, TurnDeps } from "../src/tutor/turn";
import type { PhotoReading } from "../src/tutor/vision";
import { MemoryStore } from "./memoryStore";
import type { Ports } from "../src/features/callbacks";
import { makeToolRunner } from "../src/features/tools";
import type { BookingRequest } from "../src/tutor/bookingReader";

export const ACCOUNT_SID = "AC" + "0123456789abcdef".repeat(2);
export const AUTH_TOKEN = "test-auth-token-0123456789";

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    twilioAccountSid: ACCOUNT_SID,
    twilioAuthToken: AUTH_TOKEN,
    publicBaseUrl: "https://abc123.lambda-url.us-east-1.on.aws",
    wsUrl: "wss://ws123.execute-api.us-east-1.amazonaws.com/prod",
    table: "kopallo-voice",
    callerHashSecret: "x".repeat(40),
    model: "us.anthropic.claude-haiku-5-5",
    aiRoutes: [{ provider: "bedrock", model: "us.anthropic.claude-haiku-5-5" }],
    aiVisionRoutes: [{ provider: "bedrock", model: "us.anthropic.claude-haiku-5-5" }],
    anthropicApiKey: null,
    groqApiKey: null,
    cerebrasApiKey: null,
    openrouterApiKey: null,
    openrouterAllowTraining: false,
    claudeDailyCap: 1000,
    groqDailyCap: 900,
    cerebrasDailyCap: 0,
    openrouterDailyCap: 45,
    bedrockDailyCap: 0,
    aiFirstTokenMs: 7000,
    aiHistoryMessages: 24,
    aiRateWaitSeconds: 0,
    aiMaxTokens: 1000,
    logSpeech: false,
    effort: "low",
    thinking: "adaptive",
    eagerToolStreaming: true,
    language: "en-US",
    extraLanguages: ["af-ZA", "zu-ZA", "tn-ZA"],
    languageVoice: "ygiXC2Oa1BiHksD3WkJZ-v4",
    quietSeconds: 20,
    ttsProvider: null,
    voice: null,
    transcriptionProvider: null,
    speechModel: null,
    maxCallSeconds: 900,
    maxCallsPerCallerPerDay: 10,
    maxWebCallsPerDay: 50,
    maxPhotosPerCall: 2,
    photoTextNumbers: null,
    photoTextFrom: ["+1"],
    listenMixed: false,
    twilioApiKeySid: null,
    twilioApiKeySecret: null,
    twimlAppSid: null,
    tokenAccessCode: null,
    allowedOrigin: null,
    functionName: "kopallo-voice",
    callbackLines: [],
    missedCallLines: [],
    callbackDelaySeconds: 300,
    callbackCountries: ["+27", "+1"],
    timeZones: [
      { prefix: "+27", zone: "Africa/Johannesburg" },
      { prefix: "+1", zone: "America/New_York" },
    ],
    callbackFirstHour: 7,
    callbackLastHour: 20,
    callbackMaxDaysAhead: 14,
    maxCallbacksPerCallerPerDay: 3,
    maxCheckBacksPerCallerPerDay: 6,
    maxCallbacksPerDay: 50,
    schedulerRoleArn: null,
    callbackTargetArn: null,
    machineDetection: true,
    maxTextRepliesPerCallerPerDay: 5,
    memoryDays: 0,
    moodCues: true,
    echoFilter: false,
    turnMinSilenceMs: 700,
    interruptSensitivity: "medium",
    turnDetection: false,
    recapFrom: null,
    recapCountries: ["+27", "+1"],
    maxRecapsPerCallerPerDay: 2,
    reportDays: 90,
    reportReceiver: "an adult who looks after these reports",
    reportReviewCode: null,
    reportNotifyEmail: null,
    reportFromEmail: null,
    maxReportsPerDay: 100,
    ...over,
  };
}

/** One scripted Claude reply: text pieces to stream, then the final message. */
export interface Scripted {
  deltas: string[];
  message: Partial<Message> & Pick<Message, "content" | "stop_reason">;
  /** Runs after the first delta, e.g. to simulate the caller cutting in. */
  afterFirstDelta?: () => Promise<void> | void;
  /** Runs right after a tool call starts, before its input is finished (to see what was said by then). */
  afterToolStart?: () => Promise<void> | void;
}

export function scriptedStream(replies: Scripted[], calls: MessageCreateParamsNonStreaming[] = []): StreamFn {
  let i = 0;
  return async (params, onText, signal, _onWait, _tools, onToolStart) => {
    calls.push(structuredClone(params));
    const r = replies[i++];
    if (!r) throw new Error("No more scripted replies");
    for (let d = 0; d < r.deltas.length; d++) {
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "APIUserAbortError" });
      onText(r.deltas[d]);
      if (d === 0 && r.afterFirstDelta) await r.afterFirstDelta();
      await new Promise((res) => setTimeout(res, 5));
    }
    // Like the real stream: a tool call starts, then its input takes a while to write.
    for (const b of r.message.content ?? []) {
      if (b.type !== "tool_use") continue;
      onToolStart?.(b.name);
      await new Promise((res) => setTimeout(res, 5));
      if (r.afterToolStart) await r.afterToolStart();
    }
    if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "APIUserAbortError" });
    return {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: params.model,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      ...r.message,
    } as Message;
  };
}

/** What the fake scheduler and Twilio were asked to do. */
export interface PortLog {
  schedules: Map<string, { at: Date; job: Job }>;
  deleted: string[];
  calls: { to: string; from: string }[];
  texts: { to: string; from: string; body: string }[];
  emails: { to: string; from: string; subject: string; body: string }[];
  /** Call SIDs ended through the REST fallback after a goodbye. */
  ended: string[];
}

export function makeContext(
  opts: { cfg?: Config; stream?: StreamFn; reading?: PhotoReading | Error; booking?: BookingRequest | Error; now?: () => number } = {},
) {
  const cfg = opts.cfg ?? testConfig();
  const store = new MemoryStore();
  const sent: { connectionId: string; data: string }[] = [];
  const jobs: Job[] = [];
  const logs: { event: string; detail?: Record<string, unknown> }[] = [];
  let ids = 0;
  const newId = () => `id-${++ids}`;
  const now = opts.now ?? (() => Date.now());
  const portLog: PortLog = { schedules: new Map(), deleted: [], calls: [], texts: [], emails: [], ended: [] };
  const ports: Ports = {
    async createSchedule(name, at, job) {
      portLog.schedules.set(name, { at, job });
    },
    async deleteSchedule(name) {
      portLog.deleted.push(name);
      portLog.schedules.delete(name);
    },
    async placeCall(to, from) {
      portLog.calls.push({ to, from });
      return "CA" + "0".repeat(32);
    },
    async sendSms(to, from, body) {
      portLog.texts.push({ to, from, body });
    },
    async endCall(callSid) {
      portLog.ended.push(callSid);
      return "completed";
    },
    async sendEmail(to, from, subject, body) {
      portLog.emails.push({ to, from, subject, body });
    },
  };
  const log = (event: string, detail?: Record<string, unknown>) => logs.push({ event, detail });
  const turn: TurnDeps = {
    store,
    send: async (connectionId, data) => {
      if (!store.calls.has(connectionId)) return false;
      sent.push({ connectionId, data });
      return true;
    },
    stream: opts.stream ?? scriptedStream([]),
    settings: {
      model: cfg.model,
      effort: cfg.effort,
      thinking: cfg.thinking,
      eagerToolStreaming: cfg.eagerToolStreaming,
      maxCallSeconds: cfg.maxCallSeconds,
      moodCues: cfg.moodCues,
    },
    now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    keepFacts: makeFactKeeper({ cfg, store, now, log }),
    tools: makeToolRunner({ cfg, store, ports, now, newId, log, startJob: async (job) => {
      jobs.push(job);
    }, send: async (connectionId, data) => {
      if (!store.calls.has(connectionId)) return false;
      sent.push({ connectionId, data });
      return true;
    } }),
  };
  const ctx: AppContext = {
    cfg,
    store,
    turn,
    startJob: async (job) => {
      jobs.push(job);
    },
    readTwilioPhoto: async () => {
      if (opts.reading instanceof Error) throw opts.reading;
      return opts.reading ?? { readable: false, lines: [] };
    },
    readImage: async () => {
      if (opts.reading instanceof Error) throw opts.reading;
      return opts.reading ?? { readable: false, lines: [] };
    },
    readBookingText: async () => {
      if (opts.booking instanceof Error) throw opts.booking;
      return opts.booking ?? { action: "other" };
    },
    ports,
    newId,
  };
  return { ctx, store, sent, jobs, logs, portLog };
}

/** The text frames sent to the caller, parsed. */
export function spoken(sent: { data: string }[]) {
  return sent.map((s) => JSON.parse(s.data) as { type: string; token?: string; last?: boolean; handoffData?: string });
}

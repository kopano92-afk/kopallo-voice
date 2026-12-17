import { countryPart, smsFailure } from "./twilio/sms";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { CreateScheduleCommand, DeleteScheduleCommand, SchedulerClient } from "@aws-sdk/client-scheduler";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import twilio from "twilio";
import type { Ports } from "./features/callbacks";
import { makeToolRunner } from "./features/tools";
import { readBookingText, type BookingRequest } from "./tutor/bookingReader";
import { callbackEndpoint, config, type Config } from "./config";
import { DynamoCallStore } from "./store/dynamo";
import type { CallStore } from "./store/types";
import { makeLanguageFollower } from "./features/languageFollow";
import { makeFactKeeper } from "./tutor/callFacts";
import { AiChain } from "./ai/chain";
import { cerebrasProvider, groqProvider, openRouterProvider } from "./ai/openaiCompat";
import { anthropicBackend, bedrockBackend } from "./tutor/claude";
import type { TurnDeps } from "./tutor/turn";
import type { ImageType, PhotoReading } from "./tutor/vision";
import { fetchTwilioMedia, readPhoto } from "./tutor/vision";
import { makeSender } from "./ws/send";

/** Work that runs in a second, asynchronous run of this same function. */
export type Job =
  | { kind: "photo"; connectionId: string; mediaUrl: string }
  | { kind: "photo-limit"; connectionId: string }
  /** Started by EventBridge Scheduler when a callback is due. */
  | { kind: "callback"; id: string }
  /** Started by EventBridge Scheduler: the study pack's reminder text the evening before a test. */
  | { kind: "reminder"; id: string }
  /**
   * Waits, then checks in if the line has gone quiet. `marker` is the call's
   * active turn when the wait began ("" before the learner first speaks);
   * anything the learner says changes it, and the check-in is dropped.
   */
  | { kind: "quiet"; connectionId: string; marker: string; waitMs: number; round: 1 | 2; why: QuietReason }
  /** The thinking timer the learner asked for: ends the timer `id` and has the tutor check back. */
  | { kind: "timer"; connectionId: string; id: string };

/** "busy": the AI was rate-limited, so Kopallo said it would come back to the learner's words, and does so after a short wait. */
export type QuietReason = "greeting" | "reply" | "interrupt" | "busy";

/** Everything the handlers need, so tests can swap in fakes. */
export interface AppContext {
  cfg: Config;
  store: CallStore;
  turn: TurnDeps;
  /** Starts a job without waiting for it (Lambda async invoke). */
  startJob(job: Job): Promise<void>;
  /** Downloads a texted photo and reads the working in it. */
  readTwilioPhoto(mediaUrl: string): Promise<PhotoReading>;
  /** Reads the working in a photo uploaded from the website. */
  readImage(image: { bytes: Uint8Array; type: ImageType }): Promise<PhotoReading>;
  /** Reads what a learner's text asks for ("call me at 4"). `now` is their date and time in words. */
  readBookingText(text: string, now: string): Promise<BookingRequest>;
  /** The scheduler and Twilio's REST API, for callbacks and recap texts. */
  ports: Ports;
  newId(): string;
}

/** Logs one JSON line with ids and outcomes only. Nothing a caller said is ever logged. */
export function log(event: string, detail: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...detail }));
}

let cached: AppContext | null = null;

export function appContext(): AppContext {
  if (cached) return cached;
  const cfg = config();
  const store = new DynamoCallStore(cfg.table);
  const lambda = new LambdaClient({});
  const scheduler = new SchedulerClient({});
  let ses: SESv2Client | null = null;
  let rest: ReturnType<typeof twilio> | null = null;
  const twilioRest = () => (rest ??= twilio(cfg.twilioAccountSid, cfg.twilioAuthToken, { timeout: 10_000 }));
  const newId = () => crypto.randomUUID();
  const ai = new AiChain({
    store,
    log,
    now: () => Date.now(),
    fetchFn: (input, init) => fetch(input, init),
    compat: {
      ...(cfg.groqApiKey ? { groq: groqProvider(cfg.groqApiKey) } : {}),
      ...(cfg.cerebrasApiKey ? { cerebras: cerebrasProvider(cfg.cerebrasApiKey) } : {}),
      ...(cfg.openrouterApiKey ? { openrouter: openRouterProvider(cfg.openrouterApiKey, cfg.openrouterAllowTraining) } : {}),
    },
    // Bedrock is only reached when a route names it, so its client is made lazily.
    bedrock: [...cfg.aiRoutes, ...cfg.aiVisionRoutes].some((r) => r.provider === "bedrock") ? bedrockBackend() : null,
    anthropic: cfg.anthropicApiKey ? anthropicBackend(cfg.anthropicApiKey, cfg.aiFirstTokenMs) : null,
    dailyCaps: { anthropic: cfg.claudeDailyCap, groq: cfg.groqDailyCap, cerebras: cfg.cerebrasDailyCap, openrouter: cfg.openrouterDailyCap, bedrock: cfg.bedrockDailyCap },
    firstByteMs: cfg.aiFirstTokenMs,
    historyMessages: cfg.aiHistoryMessages,
    rateWaitMs: cfg.aiRateWaitSeconds * 1000,
    compatMaxTokens: cfg.aiMaxTokens,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  const askJson = (job: Parameters<AiChain["json"]>[1]) => ai.json(cfg.aiVisionRoutes, job);
  const ports: Ports = {
    async createSchedule(name, at, job) {
      if (!cfg.callbackTargetArn || !cfg.schedulerRoleArn) throw new Error("Callbacks are not set up");
      await scheduler.send(
        new CreateScheduleCommand({
          Name: name,
          GroupName: "default",
          ScheduleExpression: `at(${at.toISOString().slice(0, 19)})`,
          ScheduleExpressionTimezone: "UTC",
          FlexibleTimeWindow: { Mode: "OFF" },
          ActionAfterCompletion: "DELETE",
          Target: {
            Arn: cfg.callbackTargetArn,
            RoleArn: cfg.schedulerRoleArn,
            Input: JSON.stringify({ kopalloJob: job }),
            RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 300 },
          },
        }),
      );
    },
    async deleteSchedule(name) {
      try {
        await scheduler.send(new DeleteScheduleCommand({ Name: name, GroupName: "default" }));
      } catch (err) {
        if (!(err instanceof Error && err.name === "ResourceNotFoundException")) throw err;
      }
    },
    async placeCall(to, from) {
      const call = await twilioRest().calls.create({
        to,
        from,
        url: `${cfg.publicBaseUrl}/callback-answer`,
        method: "POST",
        timeout: 30,
        timeLimit: cfg.maxCallSeconds + 60,
        ...(cfg.machineDetection ? { machineDetection: "Enable", machineDetectionTimeout: 8 } : {}),
      });
      return call.sid;
    },
    async endCall(callSid) {
      const call = await twilioRest().calls(callSid).update({ status: "completed" });
      return call.status;
    },
    async sendSms(to, from, body) {
      // Logged here so every text (practice, recaps, reminders) shows whether Twilio took it.
      try {
        const m = await twilioRest().messages.create({ to, from, body });
        log("sms_sent", { sid: m.sid, status: m.status, segments: m.numSegments, to: countryPart(to) });
      } catch (err) {
        log("sms_failed", { ...smsFailure(err), to: countryPart(to) });
        throw err;
      }
    },
    async sendEmail(to, from, subject, body) {
      ses ??= new SESv2Client({});
      await ses.send(
        new SendEmailCommand({
          FromEmailAddress: from,
          Destination: { ToAddresses: [to] },
          Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: body } } } },
        }),
      );
    },
  };
  const send = makeSender(callbackEndpoint(cfg.wsUrl));
  const startJob = async (job: Job): Promise<void> => {
    if (!cfg.functionName) throw new Error("AWS_LAMBDA_FUNCTION_NAME is not set");
    await lambda.send(
      new InvokeCommand({
        FunctionName: cfg.functionName,
        InvocationType: "Event",
        Payload: new TextEncoder().encode(JSON.stringify({ kopalloJob: job })),
      }),
    );
  };
  const tools = makeToolRunner({ cfg, store, ports, now: () => Date.now(), newId, log, send, startJob });
  cached = {
    cfg,
    store,
    turn: {
      store,
      send,
      stream: ai.stream(cfg.aiRoutes),
      settings: {
        model: cfg.model,
        effort: cfg.effort,
        thinking: cfg.thinking,
        eagerToolStreaming: cfg.eagerToolStreaming,
        maxCallSeconds: cfg.maxCallSeconds,
        moodCues: cfg.moodCues,
        logSpeech: cfg.logSpeech,
      },
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log,
      tools,
      followLanguage: makeLanguageFollower({ cfg, store, tools, now: () => Date.now(), log }),
      keepFacts: makeFactKeeper({ cfg, store, now: () => Date.now(), log }),
    },
    startJob,
    async readTwilioPhoto(mediaUrl) {
      const image = await fetchTwilioMedia(mediaUrl, cfg.twilioAccountSid, cfg.twilioAuthToken);
      return readPhoto(askJson, image);
    },
    async readImage(image) {
      return readPhoto(askJson, image);
    },
    readBookingText: (text, now) => readBookingText(askJson, text, now),
    ports,
    newId,
  };
  return cached;
}

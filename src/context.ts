import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { callbackEndpoint, config, type Config } from "./config";
import { DynamoCallStore } from "./store/dynamo";
import type { CallStore } from "./store/types";
import { bedrock, bedrockStream } from "./tutor/claude";
import type { TurnDeps } from "./tutor/turn";
import type { ImageType, PhotoReading } from "./tutor/vision";
import { fetchTwilioMedia, readPhoto } from "./tutor/vision";
import { makeSender } from "./ws/send";

/** Work that runs in a second, asynchronous run of this same function. */
export type Job = { kind: "photo"; connectionId: string; mediaUrl: string } | { kind: "photo-limit"; connectionId: string };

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
  cached = {
    cfg,
    store,
    turn: {
      store,
      send: makeSender(callbackEndpoint(cfg.wsUrl)),
      stream: bedrockStream(),
      settings: {
        model: cfg.model,
        effort: cfg.effort,
        thinking: cfg.thinking,
        eagerToolStreaming: cfg.eagerToolStreaming,
        maxCallSeconds: cfg.maxCallSeconds,
      },
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log,
    },
    async startJob(job) {
      if (!cfg.functionName) throw new Error("AWS_LAMBDA_FUNCTION_NAME is not set");
      await lambda.send(
        new InvokeCommand({
          FunctionName: cfg.functionName,
          InvocationType: "Event",
          Payload: new TextEncoder().encode(JSON.stringify({ kopalloJob: job })),
        }),
      );
    },
    async readTwilioPhoto(mediaUrl) {
      const image = await fetchTwilioMedia(mediaUrl, cfg.twilioAccountSid, cfg.twilioAuthToken);
      return readPhoto(bedrock(), cfg.model, image);
    },
    async readImage(image) {
      return readPhoto(bedrock(), cfg.model, image);
    },
    newId: () => crypto.randomUUID(),
  };
  return cached;
}

import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { dayKey, endOfDayPlus } from "../callerKey";
import type { CallStore } from "../store/types";
import type { StreamFn } from "../tutor/turn";
import {
  completeJson,
  RouteError,
  streamChat,
  toChatRequest,
  toClaudeMessage,
  type ChatContentPart,
  type CompatProvider,
  type FetchFn,
} from "./openaiCompat";
import { routeName, type AiRoute, type Provider } from "./routes";

/** A request that must come back as one JSON object: reading a photo or a booking text. */
export interface JsonJob {
  /** Short name for logs, like "photo". */
  name: string;
  prompt: string;
  image?: { bytes: Uint8Array; type: string };
  /** JSON Schema of the answer. Claude enforces it; the other providers are told it. */
  schema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
}

/** Claude on Amazon Bedrock, the optional last route. */
export interface BedrockBackend {
  stream(params: MessageCreateParamsNonStreaming, onText: (d: string) => void, signal: AbortSignal): Promise<Message>;
  json(model: string, job: JsonJob, signal: AbortSignal): Promise<unknown>;
}

export interface ChainDeps {
  store: CallStore;
  log(event: string, detail?: Record<string, unknown>): void;
  now(): number;
  fetchFn: FetchFn;
  /** Groq and OpenRouter, when their keys are set. */
  compat: Partial<Record<"groq" | "openrouter", CompatProvider>>;
  bedrock: BedrockBackend | null;
  /** Requests a day per route, per provider. 0 means no cap. */
  dailyCaps: Record<Provider, number>;
  /** Drop a route that sends nothing within this long. */
  firstByteMs: number;
  /** Messages kept from a long call for Groq and OpenRouter. */
  historyMessages: number;
  /** Most milliseconds a reply may wait for a rate-limited route to free up. 0 never waits. */
  rateWaitMs: number;
  /** Most tokens a Groq or OpenRouter reply may use (free limits count them per minute). */
  compatMaxTokens: number;
  sleep(ms: number): Promise<void>;
}

/** Seconds a route rests after a failure, by kind. 0 means try it again next time. */
function restSeconds(e: RouteError): number {
  switch (e.kind) {
    case "rate":
      // Groq says how long until its per-minute token count frees up, often a few seconds.
      return Math.min(Math.max(e.retryAfterSec ?? 20, 1), 600);
    case "too-large":
      return 60;
    case "auth":
    case "no-model":
      return 600;
    case "server":
    case "timeout":
    case "broken":
      return 20;
    default:
      return 0;
  }
}

function asRouteError(err: unknown): RouteError {
  if (err instanceof RouteError) return err;
  const status = err && typeof err === "object" ? (err as { status?: unknown }).status : undefined;
  if (typeof status === "number") {
    const kind =
      status === 429 ? "rate" : status === 401 || status === 403 ? "auth" : status === 404 ? "no-model" : status >= 500 ? "server" : status === 408 ? "timeout" : "bad-request";
    return new RouteError(kind, status, null);
  }
  const name = err instanceof Error ? err.name : "";
  return new RouteError(/timeout/i.test(name) ? "timeout" : "broken", null, null);
}

/** Thrown when words had already been spoken, so no other route may start over. */
export class AiStreamBroken extends Error {
  constructor() {
    super("The AI stopped partway through a reply");
    this.name = "AiStreamBroken";
  }
}

/** Thrown when every route is resting, capped or failed. */
export class AiUnavailable extends Error {
  constructor() {
    super("No AI route could answer");
    this.name = "AiUnavailable";
  }
}

/**
 * Tries each route in order. A route is skipped while it rests after a
 * failure (remembered in this Lambda and in DynamoDB, so other runs skip it
 * too) or once its daily cap is used up. Keys never appear in logs; only the
 * route's name, the failure kind and the HTTP status do.
 */
export class AiChain {
  private resting = new Map<string, number>();

  constructor(private deps: ChainDeps) {}

  private async available(route: AiRoute): Promise<boolean> {
    const name = routeName(route);
    const nowMs = this.deps.now();
    const until = this.resting.get(name);
    if (until && until > nowMs) return false;
    const stored = await this.deps.store.getRecord(`airest#${name}`, Math.floor(nowMs / 1000)).catch(() => null);
    if (stored && typeof stored.until === "number" && stored.until * 1000 > nowMs) {
      this.resting.set(name, stored.until * 1000);
      return false;
    }
    const cap = this.deps.dailyCaps[route.provider];
    if (cap > 0) {
      const ok = await this.deps.store.countWithin(`aicap#${name}#${dayKey(nowMs)}`, cap, endOfDayPlus(nowMs));
      if (!ok) {
        this.deps.log("ai_route_capped", { route: name });
        return false;
      }
    }
    return true;
  }

  private async failed(route: AiRoute, e: RouteError): Promise<void> {
    const name = routeName(route);
    this.deps.log("ai_route_failed", { route: name, kind: e.kind, status: e.status });
    if (e.kind === "auth") this.deps.log("ai_auth_failed", { route: name });
    const secs = restSeconds(e);
    if (secs <= 0) return;
    const nowMs = this.deps.now();
    const until = Math.floor(nowMs / 1000) + secs;
    this.resting.set(name, until * 1000);
    await this.deps.store.putRecord(`airest#${name}`, { until }, until + 60).catch(() => undefined);
  }

  private hasBackend(route: AiRoute): boolean {
    return route.provider === "bedrock" ? this.deps.bedrock !== null : Boolean(this.deps.compat[route.provider]);
  }

  /** The soonest time (ms) a resting route with a backend is free again, or null. */
  private soonestFree(routes: AiRoute[]): number | null {
    let soonest: number | null = null;
    for (const route of routes) {
      if (!this.hasBackend(route)) continue;
      const until = this.resting.get(routeName(route));
      if (until && until > this.deps.now() && (soonest === null || until < soonest)) soonest = until;
    }
    return soonest;
  }

  /**
   * The tutor's streaming call, across routes. When every route is busy
   * with a per-minute limit and nothing has been said yet, it waits for the
   * soonest one to free up (at most `rateWaitMs` in all) and tries again,
   * instead of telling the learner it lost its train of thought.
   * `onWait` is called once, before the first wait, so the caller can say
   * "one moment" instead of leaving silence.
   */
  stream(routes: AiRoute[]): StreamFn {
    return async (params, onText, signal, onWait) => {
      let tried = 0;
      const giveUpAt = this.deps.now() + this.deps.rateWaitMs;
      let waited = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        for (const route of routes) {
          if (signal.aborted) break;
          if (!this.hasBackend(route) || !(await this.available(route))) continue;
          let spoke = false;
          const say = (d: string) => {
            spoke = true;
            onText(d);
          };
          try {
            const message = await this.streamOne(route, params, say, signal);
            if (tried > 0 || waited) this.deps.log("ai_route_used", { route: routeName(route), after: tried, ...(waited ? { waited } : {}) });
            return message;
          } catch (err) {
            if (signal.aborted) throw err;
            const e = asRouteError(err);
            await this.failed(route, e);
            // Once words are out, another model starting afresh would repeat or contradict them.
            if (spoke || e.spoke) throw new AiStreamBroken();
            tried++;
          }
        }
        if (signal.aborted) break;
        const free = this.soonestFree(routes);
        if (free === null || free > giveUpAt) break;
        if (!waited) onWait?.();
        waited = true;
        const ms = Math.max(50, free - this.deps.now() + 100);
        this.deps.log("ai_rate_wait", { ms });
        await abortableSleep(this.deps.sleep, ms, signal);
      }
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      this.deps.log("ai_all_failed", { tried, ...(waited ? { waited } : {}) });
      throw new AiUnavailable();
    };
  }

  private async streamOne(
    route: AiRoute,
    params: MessageCreateParamsNonStreaming,
    onText: (d: string) => void,
    signal: AbortSignal,
  ): Promise<Message> {
    if (route.provider === "bedrock") {
      return this.deps.bedrock!.stream({ ...params, model: route.model }, onText, signal);
    }
    const provider = this.deps.compat[route.provider]!;
    const body = toChatRequest(provider, route.model, { ...params, max_tokens: Math.min(params.max_tokens, this.deps.compatMaxTokens) }, this.deps.historyMessages);
    const result = await streamChat(provider, body, onText, signal, {
      firstByteMs: this.deps.firstByteMs,
      totalMs: 45_000,
      fetchFn: this.deps.fetchFn,
    });
    return toClaudeMessage(result);
  }

  /** A JSON object, across routes. Throws AiUnavailable when no route could answer. */
  async json(routes: AiRoute[], job: JsonJob): Promise<unknown> {
    const signal = new AbortController().signal;
    let tried = 0;
    for (const route of routes) {
      if (!this.hasBackend(route) || !(await this.available(route))) continue;
      try {
        const out =
          route.provider === "bedrock"
            ? await this.deps.bedrock!.json(route.model, job, signal)
            : await completeJson(this.deps.compat[route.provider]!, route.model, jsonContent(job), job.maxTokens, signal, {
                totalMs: job.timeoutMs,
                fetchFn: this.deps.fetchFn,
              });
        if (out !== null && typeof out === "object") return out;
        // An answer that isn't JSON counts as a failure of that route, without a rest.
        await this.failed(route, new RouteError("bad-request", null, null));
      } catch (err) {
        await this.failed(route, asRouteError(err));
      }
      tried++;
    }
    this.deps.log("ai_all_failed", { job: job.name, tried });
    throw new AiUnavailable();
  }
}

/** Sleeps, but wakes early (and quietly) when the turn is cancelled. */
async function abortableSleep(sleep: (ms: number) => Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The prompt and image for Groq and OpenRouter, with the schema spelled out. */
export function jsonContent(job: JsonJob): ChatContentPart[] {
  const parts: ChatContentPart[] = [];
  if (job.image) {
    parts.push({ type: "image_url", image_url: { url: `data:${job.image.type};base64,${Buffer.from(job.image.bytes).toString("base64")}` } });
  }
  parts.push({
    type: "text",
    text: `${job.prompt}\n\nAnswer with only one JSON object that follows this JSON Schema, and no other words:\n${JSON.stringify(job.schema)}`,
  });
  return parts;
}

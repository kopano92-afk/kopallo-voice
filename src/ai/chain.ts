import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { dayKey, endOfDayPlus } from "../callerKey";
import type { CallStore } from "../store/types";
import type { StreamFn } from "../tutor/turn";
import { CHECK_TOOL_NAME } from "../tutor/prompt";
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
import { haikuCostUsd, tokenUse } from "./usage";

export { haikuCostUsd, tokenUse, type TokenUse } from "./usage";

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

/** Claude, through Anthropic's own API (the main paid route) or Amazon Bedrock (optional). */
export interface ClaudeBackend {
  stream(
    params: MessageCreateParamsNonStreaming,
    onText: (d: string) => void,
    signal: AbortSignal,
    /** Called when the reply starts a tool call, with the tool's name. */
    onToolStart?: (name: string) => void,
  ): Promise<Message>;
  json(model: string, job: JsonJob, signal: AbortSignal): Promise<unknown>;
}
export type BedrockBackend = ClaudeBackend;


export interface ChainDeps {
  store: CallStore;
  log(event: string, detail?: Record<string, unknown>): void;
  now(): number;
  fetchFn: FetchFn;
  /** Groq, Cerebras and OpenRouter, when their keys are set. */
  compat: Partial<Record<"groq" | "cerebras" | "openrouter", CompatProvider>>;
  bedrock: ClaudeBackend | null;
  /** Claude through Anthropic's API, when ANTHROPIC_API_KEY is set. */
  anthropic?: ClaudeBackend | null;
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
      status === 429
        ? "rate"
        : status === 401 || status === 402 || status === 403
          ? "auth"
          : status === 404
            ? "no-model"
            : status === 413
              ? "too-large"
              : status >= 500
                ? "server"
                : status === 408
                  ? "timeout"
                  : "bad-request";
    return new RouteError(kind, status, kind === "rate" ? retryAfterOf(err) : null);
  }
  const name = err instanceof Error ? err.name : "";
  return new RouteError(/timeout/i.test(name) ? "timeout" : "broken", null, null);
}

/** The retry-after header of an Anthropic SDK error, in seconds, when it has one. */
function retryAfterOf(err: unknown): number | null {
  const headers = (err as { headers?: unknown }).headers;
  let raw: string | null | undefined;
  if (headers && typeof (headers as Headers).get === "function") raw = (headers as Headers).get("retry-after");
  else if (headers && typeof headers === "object") raw = (headers as Record<string, string | undefined>)["retry-after"];
  const secs = raw ? Number(raw) : NaN;
  return Number.isFinite(secs) && secs >= 0 ? secs : null;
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
    this.deps.log("ai_route_failed", {
      route: name,
      kind: e.kind,
      status: e.status,
      ...(e.kind === "rate" ? { retryAfterSec: e.retryAfterSec, limit: e.limit ?? "unknown", restSec: restSeconds(e) } : {}),
    });
    if (e.kind === "auth") this.deps.log("ai_auth_failed", { route: name });
    const secs = restSeconds(e);
    if (secs <= 0) return;
    const nowMs = this.deps.now();
    const until = Math.floor(nowMs / 1000) + secs;
    this.resting.set(name, until * 1000);
    await this.deps.store.putRecord(`airest#${name}`, { until }, until + 60).catch(() => undefined);
  }

  private hasBackend(route: AiRoute): boolean {
    if (route.provider === "bedrock") return this.deps.bedrock !== null;
    if (route.provider === "anthropic") return Boolean(this.deps.anthropic);
    return Boolean(this.deps.compat[route.provider]);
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

  /** Seconds until each resting route is free again, for the log. */
  private restingNow(routes: AiRoute[]): Record<string, number> {
    const out: Record<string, number> = {};
    const nowMs = this.deps.now();
    for (const route of routes) {
      if (!this.hasBackend(route)) continue;
      const until = this.resting.get(routeName(route));
      if (until && until > nowMs) out[routeName(route)] = Math.ceil((until - nowMs) / 1000);
    }
    return out;
  }

  /**
   * The tutor's streaming call, across routes, in order. A route that says
   * it is rate-limited (429) isn't asked again in the same turn. When every
   * route is busy and nothing has been said yet, it waits once for the
   * soonest one to free up (at most `rateWaitMs`) and tries one more time,
   * instead of telling the learner it lost its train of thought. `onWait`
   * is called before that wait, so the caller can say "give me a second".
   * The returned message's `model` is the route that answered, like
   * "groq:qwen/qwen3.8-27b", for the turn's log.
   */
  stream(routes: AiRoute[]): StreamFn {
    return async (params, onText, signal, onWait, freeRouteTools, onToolStart) => {
      let tried = 0;
      let waited = false;
      const limited = new Set<string>();
      const started = this.deps.now();
      for (let pass = 0; pass < 2; pass++) {
        for (const route of routes) {
          if (signal.aborted) break;
          const name = routeName(route);
          // After a 429 a route rests; in the one pass after the wait it may be tried again only if its rest is over.
          if (pass === 0 && limited.has(name)) continue;
          if (!this.hasBackend(route) || !(await this.available(route))) continue;
          let spoke = false;
          const say = (d: string) => {
            spoke = true;
            onText(d);
          };
          const askedAt = this.deps.now();
          try {
            const { message, promptChars, maxTokens } = await this.streamOne(route, params, say, signal, freeRouteTools, onToolStart);
            const use = tokenUse(message);
            const cost = route.provider === "anthropic" ? haikuCostUsd(route.model, use) : null;
            this.deps.log("ai_answer", {
              route: name,
              ms: this.deps.now() - askedAt,
              turnMs: this.deps.now() - started,
              after: tried,
              ...(waited ? { waited } : {}),
              // About 4 characters a token: what counts against the free per-minute token limits.
              promptChars,
              estPromptTokens: Math.round(promptChars / 4),
              maxTokens,
              // Claude reports what it really counted; the free providers report nothing here.
              ...(use.input + use.output > 0
                ? { inputTokens: use.input, outputTokens: use.output, cacheReadTokens: use.cacheRead, cacheWriteTokens: use.cacheWrite }
                : {}),
              ...(cost !== null ? { estUsd: Number(cost.toFixed(6)) } : {}),
            });
            return { ...message, model: name } as Message;
          } catch (err) {
            if (signal.aborted) throw err;
            const e = asRouteError(err);
            await this.failed(route, e);
            if (e.kind === "rate") limited.add(name);
            // Once words are out, another model starting afresh would repeat or contradict them.
            if (spoke || e.spoke) throw new AiStreamBroken();
            tried++;
          }
        }
        if (signal.aborted || pass === 1) break;
        const free = this.soonestFree(routes);
        if (free === null || free > this.deps.now() + this.deps.rateWaitMs) break;
        onWait?.();
        waited = true;
        const ms = Math.max(50, free - this.deps.now() + 100);
        this.deps.log("ai_rate_wait", { ms });
        await abortableSleep(this.deps.sleep, ms, signal);
      }
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      this.deps.log("ai_all_failed", { tried, ...(waited ? { waited } : {}), resting: this.restingNow(routes) });
      throw new AiUnavailable();
    };
  }

  private async streamOne(
    route: AiRoute,
    params: MessageCreateParamsNonStreaming,
    onText: (d: string) => void,
    signal: AbortSignal,
    freeRouteTools?: ReadonlySet<string>,
    onToolStart?: (name: string) => void,
  ): Promise<{ message: Message; promptChars: number; maxTokens: number }> {
    if (route.provider === "bedrock" || route.provider === "anthropic") {
      const backend = route.provider === "bedrock" ? this.deps.bedrock! : this.deps.anthropic!;
      const promptChars = JSON.stringify({ system: params.system, tools: params.tools, messages: params.messages }).length;
      // Claude through the API gets the same reply cap as the free routes: short spoken answers cost less.
      const maxTokens = route.provider === "anthropic" ? Math.min(params.max_tokens, this.deps.compatMaxTokens) : params.max_tokens;
      const message = await backend.stream({ ...params, model: route.model, max_tokens: maxTokens }, onText, signal, onToolStart);
      return { message, promptChars, maxTokens };
    }
    const provider = this.deps.compat[route.provider as "groq" | "cerebras" | "openrouter"]!;
    const maxTokens = Math.min(params.max_tokens, this.deps.compatMaxTokens);
    // Groq, Cerebras and OpenRouter count every tool description against small per-minute
    // limits, so they get check_working plus only the tools this turn may need.
    const tools = freeRouteTools
      ? (params.tools ?? []).filter((t) => {
          const name = "name" in t ? String(t.name) : "";
          return name === CHECK_TOOL_NAME || freeRouteTools.has(name);
        })
      : params.tools;
    const body = toChatRequest(provider, route.model, { ...params, tools, max_tokens: maxTokens }, this.deps.historyMessages);
    const promptChars = JSON.stringify(body.messages).length + JSON.stringify(body.tools ?? []).length;
    const result = await streamChat(provider, body, onText, signal, {
      firstByteMs: this.deps.firstByteMs,
      totalMs: 45_000,
      fetchFn: this.deps.fetchFn,
    });
    return { message: toClaudeMessage(result), promptChars, maxTokens };
  }

  /** A JSON object, across routes. Throws AiUnavailable when no route could answer. */
  async json(routes: AiRoute[], job: JsonJob): Promise<unknown> {
    const signal = new AbortController().signal;
    let tried = 0;
    for (const route of routes) {
      if (!this.hasBackend(route) || !(await this.available(route))) continue;
      try {
        const out =
          route.provider === "bedrock" || route.provider === "anthropic"
            ? await (route.provider === "bedrock" ? this.deps.bedrock! : this.deps.anthropic!).json(route.model, job, signal)
            : await completeJson(this.deps.compat[route.provider as "groq" | "cerebras" | "openrouter"]!, route.model, jsonContent(job), job.maxTokens, signal, {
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

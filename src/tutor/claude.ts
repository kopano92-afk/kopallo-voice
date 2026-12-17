import Anthropic from "@anthropic-ai/sdk";
import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import type { ClaudeBackend, JsonJob } from "../ai/chain";
import { RouteError } from "../ai/openaiCompat";

/** The part of the Anthropic client Kopallo uses; both the API and Bedrock clients have it. */
type MessagesClient = Pick<Anthropic, "messages">;

let client: AnthropicBedrock | null = null;

/**
 * The Bedrock client signs requests with the Lambda's own IAM role, so no
 * key is stored anywhere. Region comes from AWS_REGION, which Lambda sets.
 * Bedrock is optional now: it is used only when AI_ROUTES lists it, or when
 * no provider key is set.
 */
export function bedrock(): AnthropicBedrock {
  client ??= new AnthropicBedrock({ maxRetries: 1, timeout: 60_000 });
  return client;
}

/**
 * Claude needs its own thinking block at the start of the reply it is
 * continuing in a tool loop. When another provider wrote that reply, the
 * request goes without thinking instead.
 */
export function fitThinking(params: MessageCreateParamsNonStreaming): MessageCreateParamsNonStreaming {
  if (params.thinking?.type === "disabled") return params;
  const lastAssistant = [...params.messages].reverse().find((m) => m.role === "assistant");
  if (!lastAssistant || typeof lastAssistant.content === "string") return params;
  const usesTool = lastAssistant.content.some((b) => b.type === "tool_use");
  const thought = lastAssistant.content.some((b) => b.type === "thinking" || b.type === "redacted_thinking");
  const lastIsToolResult = (() => {
    const last = params.messages[params.messages.length - 1];
    return typeof last.content !== "string" && last.content.some((b) => b.type === "tool_result");
  })();
  return usesTool && !thought && lastIsToolResult ? { ...params, thinking: { type: "disabled" } } : params;
}

/**
 * Claude through Anthropic's own API, the main route when ANTHROPIC_API_KEY
 * is set. Voice turns go without thinking and at low effort, so the first
 * words come fast and each turn costs little. The key is read from the
 * Lambda's environment and never logged.
 */
export function anthropicClient(apiKey: string): Anthropic {
  return new Anthropic({ apiKey, maxRetries: 0, timeout: 45_000 });
}

/** A voice turn's settings for Claude Haiku 5.5 through the API: no thinking, low effort. */
export function voiceTurnParams(params: MessageCreateParamsNonStreaming): MessageCreateParamsNonStreaming {
  return {
    ...params,
    // Haiku 5.5 accepts thinking "disabled" at effort high or below.
    thinking: { type: "disabled" },
    output_config: { ...(params.output_config ?? {}), effort: "low" },
  };
}

export interface ClaudeBackendOptions {
  /** Changes each tutor request before it is sent (Bedrock keeps the request's own settings). */
  shape?: (params: MessageCreateParamsNonStreaming) => MessageCreateParamsNonStreaming;
  /** Give up on a reply that starts no stream event within this long. 0 waits for the client's own timeout. */
  firstByteMs?: number;
}

/**
 * Streams one tutor reply or asks for one JSON answer. A refusal (stop reason
 * "refusal") becomes a route failure, so the chain moves on to the next route
 * when nothing was spoken yet: Haiku 5.5 has no fallback of its own.
 */
export function claudeBackend(c: () => MessagesClient, opts: ClaudeBackendOptions = {}): ClaudeBackend {
  const shape = opts.shape ?? fitThinking;
  return {
    async stream(params, onText, signal, onToolStart) {
      const local = new AbortController();
      const onAbort = () => local.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      let timedOut = false;
      const timer =
        opts.firstByteMs && opts.firstByteMs > 0
          ? setTimeout(() => {
              timedOut = true;
              local.abort();
            }, opts.firstByteMs)
          : null;
      let spoke = false;
      try {
        const stream = c().messages.stream(shape(params), { signal: local.signal });
        stream.on("streamEvent", (event) => {
          if (timer) clearTimeout(timer);
          if (onToolStart && event.type === "content_block_start" && event.content_block.type === "tool_use") {
            onToolStart(event.content_block.name);
          }
        });
        stream.on("text", (delta) => {
          spoke = true;
          onText(delta);
        });
        let message: Message;
        try {
          message = await stream.finalMessage();
        } catch (err) {
          if (timedOut && !signal.aborted) throw new RouteError("timeout", null, null, spoke);
          throw err;
        }
        if ((message.stop_reason as string) === "refusal") throw new RouteError("refused", null, null, spoke);
        return message;
      } finally {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      }
    },
    async json(model: string, job: JsonJob, signal: AbortSignal) {
      const message = await c().messages.create(
        {
          model,
          max_tokens: job.maxTokens,
          thinking: { type: "disabled" },
          output_config: { effort: "low", format: { type: "json_schema", schema: job.schema } },
          messages: [
            {
              role: "user",
              content: [
                ...(job.image
                  ? [
                      {
                        type: "image" as const,
                        source: {
                          type: "base64" as const,
                          media_type: job.image.type as "image/jpeg",
                          data: Buffer.from(job.image.bytes).toString("base64"),
                        },
                      },
                    ]
                  : []),
                { type: "text" as const, text: job.prompt },
              ],
            },
          ],
        },
        { timeout: job.timeoutMs, maxRetries: 0, signal },
      );
      if (message.stop_reason !== "end_turn") return null;
      const text = message.content.find((b) => b.type === "text")?.text ?? "";
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return null;
      }
    },
  };
}

export function bedrockBackend(c: () => AnthropicBedrock = bedrock): ClaudeBackend {
  return claudeBackend(c as unknown as () => MessagesClient);
}

/** The main Claude route: Anthropic's API, with the voice-turn settings and a first-word watchdog. */
export function anthropicBackend(apiKey: string, firstByteMs: number, c?: () => MessagesClient): ClaudeBackend {
  let made: Anthropic | null = null;
  const get = c ?? (() => (made ??= anthropicClient(apiKey)));
  return claudeBackend(get, { shape: voiceTurnParams, firstByteMs });
}

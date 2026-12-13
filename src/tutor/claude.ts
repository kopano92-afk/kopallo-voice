import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import type { BedrockBackend, JsonJob } from "../ai/chain";

let client: AnthropicBedrock | null = null;

/**
 * The Bedrock client signs requests with the Lambda's own IAM role, so no
 * key is stored anywhere. Region comes from AWS_REGION, which Lambda sets.
 * Bedrock is optional now: it is used only when AI_ROUTES lists it, or when
 * no free provider key is set.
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

export function bedrockBackend(c: () => AnthropicBedrock = bedrock): BedrockBackend {
  return {
    async stream(params, onText, signal) {
      const stream = c().messages.stream(fitThinking(params), { signal });
      stream.on("text", (delta) => onText(delta));
      return stream.finalMessage();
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

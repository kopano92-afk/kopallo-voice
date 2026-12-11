import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import type { StreamFn } from "./turn";

let client: AnthropicBedrock | null = null;

/**
 * The Bedrock client signs requests with the Lambda's own IAM role, so no
 * key is stored anywhere. Region comes from AWS_REGION, which Lambda sets.
 */
export function bedrock(): AnthropicBedrock {
  client ??= new AnthropicBedrock({ maxRetries: 1, timeout: 60_000 });
  return client;
}

export function bedrockStream(c: AnthropicBedrock = bedrock()): StreamFn {
  return async (params, onText, signal) => {
    const stream = c.messages.stream(params, { signal });
    stream.on("text", (delta) => onText(delta));
    return stream.finalMessage();
  };
}

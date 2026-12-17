import type { Message } from "@anthropic-ai/sdk/resources/messages";

/**
 * Claude Haiku 5.5's price in US dollars per million tokens, for prompts
 * under 100,000 tokens (Claude pricing page, checked 17 December 2026).
 * Kopallo's prompts are far below that. Used only for the cost in the logs.
 */
const HAIKU_55_USD_PER_MTOK = { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 };

/** Tokens a reply used, as Claude reports them (other providers report none here). */
export interface TokenUse {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function tokenUse(message: Message): TokenUse {
  const u = (message.usage ?? {}) as unknown as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) };
}

/** What a Claude Haiku 5.5 reply cost, in US dollars; null for any other model. */
export function haikuCostUsd(model: string, use: TokenUse): number | null {
  if (!/claude-haiku-5-5/.test(model)) return null;
  const p = HAIKU_55_USD_PER_MTOK;
  return (use.input * p.input + use.output * p.output + use.cacheWrite * p.cacheWrite + use.cacheRead * p.cacheRead) / 1_000_000;
}

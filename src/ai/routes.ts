/**
 * Which AI answers, in order. A route is one provider and one model, like
 * "groq:qwen/qwen3.8-27b". The tutor tries the routes in order and moves to
 * the next one when a route is resting, over its daily cap, rate-limited,
 * slow to start or failing. Free limits are per model on Groq, so listing
 * several Groq models multiplies what the free tier gives.
 */

export type Provider = "anthropic" | "groq" | "cerebras" | "openrouter" | "bedrock";
export const PROVIDERS: readonly Provider[] = ["anthropic", "groq", "cerebras", "openrouter", "bedrock"];

export interface AiRoute {
  provider: Provider;
  model: string;
}

/**
 * Claude through Anthropic's own API (paid, prepaid credit on the Claude
 * Console). Haiku 5.5 is the smallest current Claude: $0.10 per million
 * tokens in and $0.50 out for prompts under 100,000 tokens (checked 17
 * December 2026). It takes tools and reads photos.
 */
export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";

/** Groq's free models that take tools (checked 13 December 2026); qwen also reads images. */
export const DEFAULT_GROQ_MODELS = ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "openai/gpt-oss-20b"];
export const DEFAULT_GROQ_VISION_MODEL = "qwen/qwen3.8-27b";
/**
 * Cerebras models that take tools (checked 16 December 2026). On the free
 * trial qwen-3.8-27b allows 300 requests a minute and gpt-oss-120b only 5,
 * so qwen goes first. Cerebras doesn't train on what is sent to it.
 */
export const DEFAULT_CEREBRAS_MODELS = ["qwen-3.8-27b", "gpt-oss-120b"];
/** OpenRouter's free router picks a free model that supports what the request needs. */
export const DEFAULT_OPENROUTER_MODEL = "openrouter/free";

export function routeName(r: AiRoute): string {
  return `${r.provider}:${r.model}`;
}

const MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,120}$/;

/**
 * Reads "groq:qwen/qwen3.8-27b, openrouter:openrouter/free, bedrock". The
 * model is everything after the first colon. "bedrock" alone uses the
 * Claude model from CLAUDE_MODEL.
 */
export function parseRoutes(raw: string, name: string, claudeModel: string): AiRoute[] {
  const out: AiRoute[] = [];
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    const provider = (i < 0 ? part : part.slice(0, i)).toLowerCase();
    const model = i < 0 ? "" : part.slice(i + 1).trim();
    if (!(PROVIDERS as readonly string[]).includes(provider)) {
      throw new Error(`${name}: unknown provider "${provider}". Use ${PROVIDERS.join(", ")}`);
    }
    const route: AiRoute = {
      provider: provider as Provider,
      model: model || (provider === "bedrock" ? claudeModel : provider === "anthropic" ? DEFAULT_ANTHROPIC_MODEL : ""),
    };
    if (!MODEL_PATTERN.test(route.model)) throw new Error(`${name}: give a model after "${provider}:"`);
    if (!out.some((r) => routeName(r) === routeName(route))) out.push(route);
  }
  if (out.length === 0) throw new Error(`${name} lists no routes`);
  return out;
}

export interface RouteKeys {
  anthropic?: boolean;
  groq: boolean;
  cerebras?: boolean;
  openrouter: boolean;
}

/**
 * Routes used when AI_ROUTES isn't set: every route that has a key, Claude
 * (Anthropic API) first, then Groq, Cerebras and OpenRouter as backups; else Bedrock.
 */
export function defaultRoutes(keys: RouteKeys, claudeModel: string): AiRoute[] {
  const out: AiRoute[] = [];
  if (keys.anthropic) out.push({ provider: "anthropic", model: DEFAULT_ANTHROPIC_MODEL });
  if (keys.groq) for (const model of DEFAULT_GROQ_MODELS) out.push({ provider: "groq", model });
  if (keys.cerebras) for (const model of DEFAULT_CEREBRAS_MODELS) out.push({ provider: "cerebras", model });
  if (keys.openrouter) out.push({ provider: "openrouter", model: DEFAULT_OPENROUTER_MODEL });
  return out.length > 0 ? out : [{ provider: "bedrock", model: claudeModel }];
}

/** Routes for reading photos and booking texts when AI_VISION_ROUTES isn't set. */
export function defaultVisionRoutes(keys: RouteKeys, claudeModel: string): AiRoute[] {
  const out: AiRoute[] = [];
  if (keys.anthropic) out.push({ provider: "anthropic", model: DEFAULT_ANTHROPIC_MODEL });
  if (keys.groq) out.push({ provider: "groq", model: DEFAULT_GROQ_VISION_MODEL });
  if (keys.openrouter) out.push({ provider: "openrouter", model: DEFAULT_OPENROUTER_MODEL });
  return out.length > 0 ? out : [{ provider: "bedrock", model: claudeModel }];
}

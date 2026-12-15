import "server-only";
import { getEnv, type Env } from "@/lib/env";
import { AnthropicProvider } from "@/lib/llm/anthropic";
import { GroqProvider } from "@/lib/llm/groq";
import type { LlmProvider } from "@/lib/llm/types";

type ProviderEnv = Pick<
  Env,
  "LLM_PROVIDER" | "GROQ_API_KEY" | "GROQ_LLM_MODEL" | "ANTHROPIC_API_KEY" | "ANTHROPIC_MODEL"
>;

/**
 * Picks the LLM by LLM_PROVIDER (default groq). The quota/billing fallback to
 * the other provider is added in M5.
 */
export function createLlmProvider(env: ProviderEnv): LlmProvider {
  if (env.LLM_PROVIDER === "anthropic") {
    if (!env.ANTHROPIC_API_KEY) {
      throw new Error(
        "LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set. " +
          "This account has no Anthropic credit: set LLM_PROVIDER=groq in .env.local.",
      );
    }
    return new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL });
  }
  return new GroqProvider({ apiKey: env.GROQ_API_KEY, model: env.GROQ_LLM_MODEL });
}

let cached: LlmProvider | undefined;

export function getLlmProvider(): LlmProvider {
  cached ??= createLlmProvider(getEnv());
  return cached;
}

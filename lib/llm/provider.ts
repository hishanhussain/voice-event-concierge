import "server-only";
import { getEnv, type Env } from "@/lib/env";
import { AnthropicProvider } from "@/lib/llm/anthropic";
import { GroqProvider } from "@/lib/llm/groq";
import { lastGroqReading, recordGroqHeaders } from "@/lib/quota";
import {
  toLlmError,
  type LlmError,
  type LlmEvent,
  type LlmProvider,
  type LlmProviderName,
  type LlmRequest,
} from "@/lib/llm/types";

type ProviderEnv = Pick<
  Env,
  "LLM_PROVIDER" | "GROQ_API_KEY" | "GROQ_LLM_MODEL" | "ANTHROPIC_API_KEY" | "ANTHROPIC_MODEL"
> &
  Partial<Pick<Env, "GROQ_FORCE_DAILY_LIMIT">>;

/** GROQ_FORCE_DAILY_LIMIT works only under `npm run dev`: never in a build, a test or production. */
export function forceDailyLimitActive(env: Partial<Pick<Env, "GROQ_FORCE_DAILY_LIMIT">>): boolean {
  return env.GROQ_FORCE_DAILY_LIMIT === true && process.env.NODE_ENV === "development";
}

/** Only a limit or a billing refusal moves to the other provider; auth and other errors do not. */
export function shouldFallBack(err: LlmError): boolean {
  return err.kind === "rate_limit" || err.kind === "billing";
}

/**
 * Streams from the primary provider. If the primary fails with a quota or
 * billing error before sending any text, it streams from the fallback instead,
 * after a `fallback` event so the route can log which provider answered.
 *
 * With no fallback (the other provider's key is not set), or when the fallback
 * fails too, the error is thrown and the route gives the "busy" answer.
 * An error after text has started is thrown as is: half an answer cannot be
 * finished by another model. This class retries nothing itself: GroqProvider
 * already did its one wait-and-retry on a short per-minute 429 (never a loop,
 * never on the daily limit), so a limit seen here is one to move past.
 */
export class FallbackLlmProvider implements LlmProvider {
  readonly name: LlmProviderName;
  readonly model: string;

  constructor(
    readonly primary: LlmProvider,
    readonly fallback: LlmProvider | null,
  ) {
    this.name = primary.name;
    this.model = primary.model;
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
    const fallback = this.fallback;
    let started = false;
    let primaryError: LlmError;
    try {
      for await (const event of this.primary.stream(request)) {
        if (event.type === "text") started = true;
        yield event;
      }
      return;
    } catch (err) {
      primaryError = toLlmError(this.primary.name, err);
    }

    if (primaryError.kind === "billing") {
      // CLAUDE.md: a billing error is for the developer to see, never worked around silently.
      console.error(
        `LLM billing error from ${primaryError.provider}: ${primaryError.message}. ` +
          "Check the account; this project must not need a card or paid plan.",
      );
    }
    if (started || !shouldFallBack(primaryError) || fallback === null || request.signal?.aborted) {
      throw primaryError;
    }

    console.warn(
      `LLM fallback: ${primaryError.provider} ${primaryError.kind} (${primaryError.message}); ` +
        `trying ${fallback.name} ${fallback.model}`,
    );
    yield {
      type: "fallback",
      from: primaryError.provider,
      provider: fallback.name,
      model: fallback.model,
      reason: primaryError.kind,
      message: primaryError.message,
    };
    try {
      yield* fallback.stream(request);
    } catch (err) {
      throw toLlmError(fallback.name, err);
    }
  }
}

function groq(env: ProviderEnv): GroqProvider {
  const model = env.GROQ_LLM_MODEL;
  return new GroqProvider({
    apiKey: env.GROQ_API_KEY,
    model,
    onHeaders: (headers) => recordGroqHeaders(model, headers),
    forceDailyLimit: forceDailyLimitActive(env)
      ? { resetSeconds: () => lastGroqReading(model)?.resetSeconds ?? FORCED_RESET_SECONDS }
      : null,
  });
}

/** The forced daily limit's "more answers in" time when no real reading exists yet: one refill step. */
const FORCED_RESET_SECONDS = 14 * 60;

/**
 * Picks the primary LLM by LLM_PROVIDER (default groq) and adds the other
 * provider as fallback only when its key is set. With no Anthropic key (no
 * credit on this account), Groq has no fallback and a Groq limit gives "busy".
 */
export function createLlmProvider(env: ProviderEnv): FallbackLlmProvider {
  if (env.LLM_PROVIDER === "anthropic") {
    if (!env.ANTHROPIC_API_KEY) {
      throw new Error(
        "LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set. " +
          "This account has no Anthropic credit: set LLM_PROVIDER=groq in .env.local.",
      );
    }
    const primary = new AnthropicProvider({
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.ANTHROPIC_MODEL,
    });
    return new FallbackLlmProvider(primary, env.GROQ_API_KEY ? groq(env) : null);
  }
  const fallback = env.ANTHROPIC_API_KEY
    ? new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL })
    : null;
  return new FallbackLlmProvider(groq(env), fallback);
}

let cached: LlmProvider | undefined;

export function getLlmProvider(): LlmProvider {
  cached ??= createLlmProvider(getEnv());
  return cached;
}

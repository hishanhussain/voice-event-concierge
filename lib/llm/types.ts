/**
 * The one stream format every LLM provider is turned into, so the chat route
 * never sees provider-specific events: zero or more `text` deltas, then exactly
 * one `final` event with the token counts. Errors are thrown as LlmError.
 */

export type LlmProviderName = "groq" | "anthropic";

/** Spoken answers are short; CLAUDE.md caps every answer at 400 output tokens. */
export const MAX_OUTPUT_TOKENS = 400;

export type ChatTurn = { role: "user" | "assistant"; content: string };

export type LlmRequest = {
  system: string;
  /** Earlier turns, then the current user turn last. */
  messages: ChatTurn[];
  signal?: AbortSignal;
};

export type LlmTextEvent = { type: "text"; text: string };
export type LlmFinalEvent = {
  type: "final";
  /** null when the provider did not report a count. */
  inputTokens: number | null;
  outputTokens: number | null;
};
/**
 * The primary provider hit a quota or billing error before any text, and the
 * rest of the stream comes from `provider` instead (see lib/llm/provider.ts).
 */
export type LlmFallbackEvent = {
  type: "fallback";
  from: LlmProviderName;
  provider: LlmProviderName;
  model: string;
  reason: LlmErrorKind;
  message: string;
};
export type LlmEvent = LlmTextEvent | LlmFinalEvent | LlmFallbackEvent;

export interface LlmProvider {
  readonly name: LlmProviderName;
  readonly model: string;
  stream(request: LlmRequest): AsyncIterable<LlmEvent>;
}

/**
 * - rate_limit: 429, a per-minute or per-day limit. Never retried in a loop.
 * - billing: the provider wants payment or credit. Stop and tell the developer.
 * - auth: bad or missing key.
 * - other: anything else (network, 5xx, bad request).
 */
export type LlmErrorKind = "rate_limit" | "billing" | "auth" | "other";

export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly provider: LlmProviderName;
  readonly status: number | undefined;

  constructor(
    provider: LlmProviderName,
    kind: LlmErrorKind,
    message: string,
    options?: { status?: number; cause?: unknown },
  ) {
    super(message, { cause: options?.cause });
    this.name = "LlmError";
    this.provider = provider;
    this.kind = kind;
    this.status = options?.status;
  }
}

const BILLING_WORDS = ["billing", "credit balance", "payment", "insufficient"];

/** Maps an HTTP status and message from either SDK to an error kind. */
export function classifyHttpError(status: number | undefined, message: string): LlmErrorKind {
  const text = message.toLowerCase();
  if (status === 402) return "billing";
  // Anthropic reports "credit balance is too low" as a 400.
  if (status === 400 && BILLING_WORDS.some((w) => text.includes(w))) return "billing";
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  return "other";
}

/** Turns anything an SDK throws into an LlmError (duck-typed on `status`). */
export function toLlmError(provider: LlmProviderName, err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  const status =
    typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
      ? err.status
      : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return new LlmError(provider, classifyHttpError(status, message), message, {
    status,
    cause: err,
  });
}

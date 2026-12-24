import type { RateLimitInfo } from "@/lib/limits";

/**
 * The one stream format every LLM provider is turned into, so the chat route
 * never sees provider-specific events: zero or more `text` deltas, then at most
 * one `tool_calls` event, then exactly one `final` event with the token counts. Errors are thrown as LlmError.
 */

export type LlmProviderName = "groq" | "anthropic";

/**
 * Spoken answers are short; CLAUDE.md caps every answer at 250 output tokens.
 * Measured answers use 50-110; the cap counts against Groq's free 8,000 tokens
 * a minute, so a lower one leaves room for more answers (24 Dec 2026).
 */
export const MAX_OUTPUT_TOKENS = 250;

/** A plain turn, as the kiosk sends history. */
export type ChatTurn = { role: "user" | "assistant"; content: string };

/** One tool call the model asked for. `input` is the parsed JSON arguments (unvalidated). */
export type ToolCall = { id: string; name: string; input: unknown };

/**
 * The provider-neutral conversation. Each provider file converts it:
 * - an assistant turn with `toolCalls` becomes Groq `tool_calls` or Anthropic `tool_use` blocks;
 * - a `tool` turn becomes a Groq `tool` message or an Anthropic `tool_result` block.
 */
export type LlmMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

/** A tool as both providers need it: a name, a description and a JSON Schema for its input. */
export type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type LlmRequest = {
  system: string;
  /** Earlier turns, then the current user turn, then any tool rounds. */
  messages: LlmMessage[];
  tools?: ToolSpec[];
  /** "none" sends the tools (so earlier tool turns stay valid) but forbids new calls. */
  toolChoice?: "auto" | "none";
  signal?: AbortSignal;
};

export type LlmTextEvent = { type: "text"; text: string };
export type LlmFinalEvent = {
  type: "final";
  /** null when the provider did not report a count. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** Of inputTokens, how many Groq served from its prompt cache; absent when not reported. */
  cachedInputTokens?: number | null;
};
/**
 * A short per-minute 429 before any text: the provider waits `waitMs` and
 * tries the same call once more (lib/llm/groq.ts). Never sent twice per call.
 */
export type LlmRetryEvent = { type: "retry"; waitMs: number; reason: string };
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
/** The model asked for these tools; sent once, just before `final`. */
export type LlmToolCallsEvent = { type: "tool_calls"; calls: ToolCall[] };
export type LlmEvent = LlmTextEvent | LlmFinalEvent | LlmFallbackEvent | LlmToolCallsEvent | LlmRetryEvent;

export interface LlmProvider {
  readonly name: LlmProviderName;
  readonly model: string;
  stream(request: LlmRequest): AsyncIterable<LlmEvent>;
}

/**
 * - rate_limit: 429, a per-minute or per-day limit. A short per-minute one is
 *   waited out and retried once (Groq only); never a loop, never the daily one.
 * - billing: the provider wants payment or credit. Stop and tell the developer.
 * - auth: bad or missing key.
 * - other: anything else (network, 5xx, bad request).
 */
export type LlmErrorKind = "rate_limit" | "billing" | "auth" | "other";

export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly provider: LlmProviderName;
  readonly status: number | undefined;
  /** For a rate_limit: which limit it was and how long to wait, as far as the 429 says. */
  readonly rateLimit: RateLimitInfo | undefined;

  constructor(
    provider: LlmProviderName,
    kind: LlmErrorKind,
    message: string,
    options?: { status?: number; cause?: unknown; rateLimit?: RateLimitInfo },
  ) {
    super(message, { cause: options?.cause });
    this.name = "LlmError";
    this.provider = provider;
    this.kind = kind;
    this.status = options?.status;
    this.rateLimit = options?.rateLimit;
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

/**
 * Tool arguments arrive as a JSON string. Empty means no arguments. Text that
 * is not JSON is passed on as is, so the tool's zod check rejects it and the
 * model is told what was wrong.
 */
export function parseToolArguments(json: string): unknown {
  if (json.trim() === "") return {};
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return json;
  }
}

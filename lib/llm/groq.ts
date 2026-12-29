import "server-only";
import Groq, { APIConnectionError, APIConnectionTimeoutError } from "groq-sdk";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "groq-sdk/resources/chat/completions";
import { classifyGroqRateLimit, MAX_RETRY_WAIT_SECONDS, RETRY_MARGIN_MS } from "@/lib/limits";
import {
  LlmError,
  MAX_OUTPUT_TOKENS,
  parseToolArguments,
  toLlmError,
  type LlmEvent,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type ToolCall,
  type ToolSpec,
} from "@/lib/llm/types";
import { retryOnNetworkError } from "@/lib/net";

/**
 * The SDK's "Connection error.": the request failed before Groq answered,
 * usually because Node reused a keep-alive socket Groq had already closed (the
 * first request after the kiosk sat idle), or a DNS blip. It never reached Groq, so one retry
 * costs no quota. A timeout is not retried: Groq may have done the work.
 */
export function isGroqConnectionError(err: unknown): boolean {
  return err instanceof APIConnectionError && !(err instanceof APIConnectionTimeoutError);
}

/** The slice of the Groq client this file uses, so tests can pass a fake. */
export type GroqChatClient = Pick<Groq, "chat">;

/** Our tool specs in Groq's (OpenAI-style) function format. */
export function toGroqTools(tools: ToolSpec[]): ChatCompletionTool[] {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** The neutral conversation as Groq chat messages, after the system message. */
export function toGroqMessages(system: string, messages: LlmMessage[]): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: m.content === "" ? null : m.content,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

type HeadersLike = { get(name: string): string | null };

/** The headers of a failed Groq call (APIError.headers), when there are any. */
function errorHeaders(err: unknown): HeadersLike | undefined {
  if (typeof err !== "object" || err === null || !("headers" in err)) return undefined;
  const h = (err as { headers: unknown }).headers;
  return typeof h === "object" && h !== null && typeof (h as HeadersLike).get === "function"
    ? (h as HeadersLike)
    : undefined;
}

/** Prefix of every daily-limit error, so daily hits are easy to count in request_log.error. */
export const GROQ_DAILY_LIMIT_PREFIX = "groq_daily_limit";

/**
 * A Groq error as an LlmError. A 429 also gets what it says about its limit
 * (lib/limits.ts); a daily one gets the groq_daily_limit prefix.
 */
export function toGroqError(err: unknown): LlmError {
  const base = toLlmError("groq", err);
  if (base.kind !== "rate_limit" || base.rateLimit) return base;
  const rateLimit = classifyGroqRateLimit(base.message, errorHeaders(err));
  const message =
    rateLimit.scope === "daily" && !base.message.startsWith(GROQ_DAILY_LIMIT_PREFIX)
      ? `${GROQ_DAILY_LIMIT_PREFIX}: ${base.message}`
      : base.message;
  return new LlmError("groq", "rate_limit", message, { status: base.status, cause: err, rateLimit });
}

/** Waits `ms`, or rejects at once when the visitor goes away. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type GroqProviderOptions = {
  apiKey: string;
  model: string;
  client?: GroqChatClient;
  /** Called with the response headers of every call, a 429 included (lib/quota.ts saves them). */
  onHeaders?: (headers: HeadersLike) => void;
  /**
   * Dev only (GROQ_FORCE_DAILY_LIMIT=1 with `npm run dev`): every call fails as
   * if the day's requests were used up, without calling Groq. createLlmProvider
   * never sets it in production.
   */
  forceDailyLimit?: { resetSeconds: () => number | null } | null;
  /** For tests: how to wait before the one retry. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * The live LLM: Groq's free `openai/gpt-oss-120b` (8,000 tokens a minute and
 * 100 requests a day, measured; see CLAUDE.md). `maxRetries: 0` because the
 * SDK would otherwise retry a 429 twice on its own. Instead this class does one
 * wait-and-retry on a short per-minute 429 (wait of MAX_RETRY_WAIT_SECONDS or
 * less, before any text has streamed), never a loop and never on the daily
 * limit; any other limit is thrown for FallbackLlmProvider and the route.
 */
export class GroqProvider implements LlmProvider {
  readonly name = "groq" as const;
  readonly model: string;
  private readonly client: GroqChatClient;
  private readonly onHeaders: ((headers: HeadersLike) => void) | undefined;
  private readonly forceDailyLimit: GroqProviderOptions["forceDailyLimit"];
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: GroqProviderOptions) {
    this.model = options.model;
    this.client = options.client ?? new Groq({ apiKey: options.apiKey, maxRetries: 0 });
    this.onHeaders = options.onHeaders;
    this.forceDailyLimit = options.forceDailyLimit ?? null;
    this.sleep = options.sleep ?? abortableSleep;
  }

  private headersSeen(headers: HeadersLike | null | undefined) {
    if (!headers || !this.onHeaders) return;
    try {
      this.onHeaders(headers);
    } catch (err) {
      console.error("groq: reading rate-limit headers failed:", err);
    }
  }

  /** Opens the stream; a dropped connection is retried once (it never reached Groq). */
  private async open(request: LlmRequest) {
    const hasTools = request.tools !== undefined && request.tools.length > 0;
    return retryOnNetworkError(
      async () => {
        const call = this.client.chat.completions.create(
          {
            model: this.model,
            messages: toGroqMessages(request.system, request.messages),
            ...(hasTools && request.tools
              ? { tools: toGroqTools(request.tools), tool_choice: request.toolChoice ?? "auto" }
              : {}),
            stream: true,
            // max_tokens is deprecated in groq-sdk in favour of this; same cap.
            // gpt-oss reasoning tokens count against it, so reasoning is kept low.
            max_completion_tokens: MAX_OUTPUT_TOKENS,
            reasoning_effort: "low",
            include_reasoning: false,
            temperature: 0.2,
          },
          { signal: request.signal },
        );
        // The real SDK returns an APIPromise with the raw response; test fakes return a plain promise.
        if (typeof call.withResponse === "function") {
          const { data, response } = await call.withResponse();
          this.headersSeen(response.headers);
          return data;
        }
        return await call;
      },
      { signal: request.signal, isRetryable: isGroqConnectionError },
    );
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
    if (this.forceDailyLimit) {
      const reset = this.forceDailyLimit.resetSeconds();
      throw new LlmError(
        "groq",
        "rate_limit",
        `${GROQ_DAILY_LIMIT_PREFIX}: forced by GROQ_FORCE_DAILY_LIMIT=1 (dev only, Groq was not called)`,
        { status: 429, rateLimit: { scope: "daily", unit: "requests", limit: null, waitSeconds: reset } },
      );
    }

    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let cachedInputTokens: number | null | undefined;
    // Tool call deltas arrive by index: id and name first, arguments possibly in pieces.
    const pending = new Map<number, { id: string; name: string; args: string }>();
    let started = false; // text or a tool call has come back: never retried after this
    let retried = false;

    for (;;) {
      try {
        const stream = await this.open(request);
        for await (const chunk of stream) {
          const delta = chunk.choices[0]?.delta;
          const text = delta?.content;
          if (text) {
            started = true;
            yield { type: "text", text };
          }
          for (const tc of delta?.tool_calls ?? []) {
            started = true;
            const entry = pending.get(tc.index) ?? { id: "", name: "", args: "" };
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
            if (tc.function?.arguments) entry.args += tc.function.arguments;
            pending.set(tc.index, entry);
          }
          const usage = chunk.x_groq?.usage;
          if (usage) {
            inputTokens = usage.prompt_tokens;
            outputTokens = usage.completion_tokens;
            const cached = usage.prompt_tokens_details?.cached_tokens;
            if (typeof cached === "number") cachedInputTokens = cached;
          }
        }
        break;
      } catch (err) {
        this.headersSeen(errorHeaders(err));
        const error = toGroqError(err);
        const info = error.rateLimit;
        const wait = info?.waitSeconds ?? null;
        const canRetry =
          !started &&
          !retried &&
          !request.signal?.aborted &&
          error.kind === "rate_limit" &&
          info?.scope !== "daily" &&
          wait !== null &&
          wait <= MAX_RETRY_WAIT_SECONDS;
        if (!canRetry) throw error;
        retried = true;
        const waitMs = Math.ceil(wait * 1000) + RETRY_MARGIN_MS;
        console.warn(`groq: per-minute 429, waiting ${waitMs} ms and retrying once: ${error.message.slice(0, 200)}`);
        yield { type: "retry", waitMs, reason: error.message.slice(0, 200) };
        await this.sleep(waitMs, request.signal);
        pending.clear();
      }
    }
    if (pending.size > 0) {
      const calls: ToolCall[] = [...pending.entries()]
        .sort(([a], [b]) => a - b)
        .map(([index, c]) => ({
          id: c.id || `call_${index}`,
          name: c.name,
          input: parseToolArguments(c.args),
        }));
      yield { type: "tool_calls", calls };
    }
    yield {
      type: "final",
      inputTokens,
      outputTokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    };
  }
}

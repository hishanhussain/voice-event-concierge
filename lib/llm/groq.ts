import "server-only";
import Groq, { APIConnectionError, APIConnectionTimeoutError } from "groq-sdk";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "groq-sdk/resources/chat/completions";
import {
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

/**
 * The live LLM: Groq's free `openai/gpt-oss-120b` (about 30 req/min, 1,000 req/day).
 * `maxRetries: 0` because the SDK would otherwise retry a 429 twice on its own;
 * a limit is reported to the caller instead (no retry loops, see CLAUDE.md).
 */
export class GroqProvider implements LlmProvider {
  readonly name = "groq" as const;
  readonly model: string;
  private readonly client: GroqChatClient;

  constructor(options: { apiKey: string; model: string; client?: GroqChatClient }) {
    this.model = options.model;
    this.client = options.client ?? new Groq({ apiKey: options.apiKey, maxRetries: 0 });
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    // Tool call deltas arrive by index: id and name first, arguments possibly in pieces.
    const pending = new Map<number, { id: string; name: string; args: string }>();
    const hasTools = request.tools !== undefined && request.tools.length > 0;
    try {
      // Retried only while opening the stream: nothing has reached the visitor yet.
      const stream = await retryOnNetworkError(
        () =>
          this.client.chat.completions.create(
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
          ),
        { signal: request.signal, isRetryable: isGroqConnectionError },
      );
      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta;
        const text = delta?.content;
        if (text) yield { type: "text", text };
        for (const tc of delta?.tool_calls ?? []) {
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
        }
      }
    } catch (err) {
      throw toLlmError("groq", err);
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
    yield { type: "final", inputTokens, outputTokens };
  }
}

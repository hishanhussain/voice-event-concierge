import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import {
  MAX_OUTPUT_TOKENS,
  toLlmError,
  type ChatTurn,
  type LlmEvent,
  type LlmProvider,
  type LlmRequest,
} from "@/lib/llm/types";

/** The slice of the Anthropic client this file uses, so tests can pass a fake. */
export type AnthropicMessagesClient = Pick<Anthropic, "messages">;

/**
 * Claude Haiku 5.5, switchable with LLM_PROVIDER=anthropic. Not used live while
 * the account has no Anthropic credit; covered only by mocked tests.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic" as const;
  readonly model: string;
  private readonly client: AnthropicMessagesClient;

  constructor(options: { apiKey: string; model: string; client?: AnthropicMessagesClient }) {
    this.model = options.model;
    this.client = options.client ?? new Anthropic({ apiKey: options.apiKey, maxRetries: 0 });
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    try {
      const stream = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: request.system,
          messages: toAnthropicMessages(request.messages),
          stream: true,
        },
        { signal: request.signal },
      );
      for await (const event of stream) {
        if (event.type === "message_start") {
          inputTokens = event.message.usage.input_tokens;
          outputTokens = event.message.usage.output_tokens;
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "text", text: event.delta.text };
        } else if (event.type === "message_delta") {
          // Cumulative count for the whole message.
          outputTokens = event.usage.output_tokens;
        }
      }
    } catch (err) {
      throw toLlmError("anthropic", err);
    }
    yield { type: "final", inputTokens, outputTokens };
  }
}

/** The Messages API needs the first turn to be the user's. */
export function toAnthropicMessages(turns: ChatTurn[]): ChatTurn[] {
  const first = turns.findIndex((t) => t.role === "user");
  return first === -1 ? [] : turns.slice(first);
}

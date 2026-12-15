import "server-only";
import Groq from "groq-sdk";
import {
  MAX_OUTPUT_TOKENS,
  toLlmError,
  type LlmEvent,
  type LlmProvider,
  type LlmRequest,
} from "@/lib/llm/types";

/** The slice of the Groq client this file uses, so tests can pass a fake. */
export type GroqChatClient = Pick<Groq, "chat">;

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
    try {
      const stream = await this.client.chat.completions.create(
        {
          model: this.model,
          messages: [{ role: "system", content: request.system }, ...request.messages],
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
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta?.content;
        if (text) yield { type: "text", text };
        const usage = chunk.x_groq?.usage;
        if (usage) {
          inputTokens = usage.prompt_tokens;
          outputTokens = usage.completion_tokens;
        }
      }
    } catch (err) {
      throw toLlmError("groq", err);
    }
    yield { type: "final", inputTokens, outputTokens };
  }
}

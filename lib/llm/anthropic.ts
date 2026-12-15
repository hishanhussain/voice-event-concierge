import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlockParam,
  MessageParam,
  Tool,
  ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages/messages";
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

/** The slice of the Anthropic client this file uses, so tests can pass a fake. */
export type AnthropicMessagesClient = Pick<Anthropic, "messages">;

/** Our tool specs in the Messages API format. */
export function toAnthropicTools(tools: ToolSpec[]): Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: { ...t.parameters, type: "object" },
  }));
}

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
    // tool_use blocks by content-block index; their input streams as JSON pieces.
    const pending = new Map<number, { id: string; name: string; json: string }>();
    const hasTools = request.tools !== undefined && request.tools.length > 0;
    try {
      const stream = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: request.system,
          messages: toAnthropicMessages(request.messages),
          ...(hasTools && request.tools
            ? { tools: toAnthropicTools(request.tools), tool_choice: { type: request.toolChoice ?? "auto" } }
            : {}),
          stream: true,
        },
        { signal: request.signal },
      );
      for await (const event of stream) {
        if (event.type === "message_start") {
          inputTokens = event.message.usage.input_tokens;
          outputTokens = event.message.usage.output_tokens;
        } else if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
          pending.set(event.index, { id: event.content_block.id, name: event.content_block.name, json: "" });
        } else if (event.type === "content_block_delta") {
          if (event.delta.type === "text_delta") {
            yield { type: "text", text: event.delta.text };
          } else if (event.delta.type === "input_json_delta") {
            const entry = pending.get(event.index);
            if (entry) entry.json += event.delta.partial_json;
          }
        } else if (event.type === "message_delta") {
          // Cumulative count for the whole message.
          outputTokens = event.usage.output_tokens;
        }
      }
    } catch (err) {
      throw toLlmError("anthropic", err);
    }
    if (pending.size > 0) {
      const calls: ToolCall[] = [...pending.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, c]) => ({ id: c.id, name: c.name, input: parseToolArguments(c.json) }));
      yield { type: "tool_calls", calls };
    }
    yield { type: "final", inputTokens, outputTokens };
  }
}

/**
 * The neutral conversation as Messages API turns:
 * - the first turn must be the user's, so leading assistant turns are dropped;
 * - an assistant turn with tool calls becomes text plus tool_use blocks;
 * - tool results become tool_result blocks, and results that follow one
 *   another share one user message, as the API requires.
 */
export function toAnthropicMessages(messages: LlmMessage[]): MessageParam[] {
  const first = messages.findIndex((t) => t.role === "user");
  if (first === -1) return [];
  const out: MessageParam[] = [];
  for (const m of messages.slice(first)) {
    if (m.role === "tool") {
      const block: ToolResultBlockParam = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
      const last = out.at(-1);
      if (last && last.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) {
        last.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: ContentBlockParam[] = [];
      if (m.content.trim() !== "") blocks.push({ type: "text", text: m.content });
      for (const c of m.toolCalls) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input ?? {} });
      out.push({ role: "assistant", content: blocks });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

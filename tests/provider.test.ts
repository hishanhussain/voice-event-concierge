import { describe, expect, it, vi } from "vitest";
import { AnthropicProvider, toAnthropicMessages, type AnthropicMessagesClient } from "@/lib/llm/anthropic";
import { GroqProvider, type GroqChatClient } from "@/lib/llm/groq";
import { createLlmProvider } from "@/lib/llm/provider";
import { classifyHttpError, LlmError, MAX_OUTPUT_TOKENS, type LlmEvent } from "@/lib/llm/types";

async function collect(events: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

async function* fromArray<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

const request = {
  system: "You are a concierge.",
  messages: [{ role: "user" as const, content: "Where is lunch?" }],
};

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

describe("GroqProvider", () => {
  function fakeGroq(create: (...args: unknown[]) => unknown) {
    const fn = vi.fn(create);
    const client = { chat: { completions: { create: fn } } } as unknown as GroqChatClient;
    return { client, create: fn };
  }

  it("streams text deltas, then one final event with token counts", async () => {
    const { client, create } = fakeGroq(async () =>
      fromArray([
        { choices: [{ delta: { role: "assistant" } }] },
        { choices: [{ delta: { content: "Lunch is in " } }] },
        { choices: [{ delta: { content: "the Food Court [1]." } }] },
        { choices: [{ delta: {} }], x_groq: { usage: { prompt_tokens: 812, completion_tokens: 41 } } },
      ]),
    );
    const groq = new GroqProvider({ apiKey: "gsk_test", model: "openai/gpt-oss-120b", client });

    const events = await collect(groq.stream(request));

    expect(events).toEqual([
      { type: "text", text: "Lunch is in " },
      { type: "text", text: "the Food Court [1]." },
      { type: "final", inputTokens: 812, outputTokens: 41 },
    ]);
    const [params] = create.mock.calls[0] as [Record<string, unknown>];
    expect(params).toMatchObject({
      model: "openai/gpt-oss-120b",
      stream: true,
      max_completion_tokens: MAX_OUTPUT_TOKENS,
    });
    expect(MAX_OUTPUT_TOKENS).toBe(400);
    expect(params.messages).toEqual([
      { role: "system", content: "You are a concierge." },
      { role: "user", content: "Where is lunch?" },
    ]);
  });

  it("turns a 429 into a rate_limit LlmError and does not retry", async () => {
    const { client, create } = fakeGroq(async () => {
      throw httpError(429, "Rate limit reached for model openai/gpt-oss-120b on requests per day (RPD)");
    });
    const groq = new GroqProvider({ apiKey: "gsk_test", model: "openai/gpt-oss-120b", client });

    const err = await collect(groq.stream(request)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LlmError);
    expect(err).toMatchObject({ kind: "rate_limit", provider: "groq", status: 429 });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("reports null token counts when the stream has no usage", async () => {
    const { client } = fakeGroq(async () => fromArray([{ choices: [{ delta: { content: "Hi" } }] }]));
    const groq = new GroqProvider({ apiKey: "k", model: "m", client });
    const events = await collect(groq.stream(request));
    expect(events.at(-1)).toEqual({ type: "final", inputTokens: null, outputTokens: null });
  });
});

describe("AnthropicProvider (mocked only, never called live)", () => {
  function fakeAnthropic(create: (...args: unknown[]) => unknown) {
    const fn = vi.fn(create);
    const client = { messages: { create: fn } } as unknown as AnthropicMessagesClient;
    return { client, create: fn };
  }

  it("maps Messages API stream events to the same internal format", async () => {
    const { client, create } = fakeAnthropic(async () =>
      fromArray([
        { type: "message_start", message: { usage: { input_tokens: 700, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Food Court, " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hall B [2]." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
        { type: "message_stop" },
      ]),
    );
    const claude = new AnthropicProvider({ apiKey: "sk-ant-test", model: "claude-haiku-5-5", client });

    const events = await collect(claude.stream(request));

    expect(events).toEqual([
      { type: "text", text: "Food Court, " },
      { type: "text", text: "Hall B [2]." },
      { type: "final", inputTokens: 700, outputTokens: 12 },
    ]);
    const [params] = create.mock.calls[0] as [Record<string, unknown>];
    expect(params).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: 400,
      system: "You are a concierge.",
      stream: true,
    });
  });

  it("turns 'credit balance is too low' into a billing error", async () => {
    const { client } = fakeAnthropic(async () => {
      throw httpError(400, "Your credit balance is too low to access the Anthropic API.");
    });
    const claude = new AnthropicProvider({ apiKey: "k", model: "claude-haiku-5-5", client });
    await expect(collect(claude.stream(request))).rejects.toMatchObject({
      kind: "billing",
      provider: "anthropic",
    });
  });

  it("drops leading assistant turns so the first message is the user's", () => {
    expect(
      toAnthropicMessages([
        { role: "assistant", content: "Welcome!" },
        { role: "user", content: "Hi" },
      ]),
    ).toEqual([{ role: "user", content: "Hi" }]);
  });
});

describe("createLlmProvider", () => {
  const base = {
    GROQ_API_KEY: "gsk_test",
    GROQ_LLM_MODEL: "openai/gpt-oss-120b",
    ANTHROPIC_MODEL: "claude-haiku-5-5",
    ANTHROPIC_API_KEY: undefined,
  };

  it("picks Groq by default", () => {
    const llm = createLlmProvider({ ...base, LLM_PROVIDER: "groq" });
    expect(llm.name).toBe("groq");
    expect(llm.model).toBe("openai/gpt-oss-120b");
  });

  it("picks Anthropic when asked and a key is set", () => {
    const llm = createLlmProvider({ ...base, LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant" });
    expect(llm.name).toBe("anthropic");
    expect(llm.model).toBe("claude-haiku-5-5");
  });

  it("fails with a clear message when Anthropic is picked with no key", () => {
    expect(() => createLlmProvider({ ...base, LLM_PROVIDER: "anthropic" })).toThrow(
      /ANTHROPIC_API_KEY is not set[\s\S]*LLM_PROVIDER=groq/,
    );
  });
});

describe("classifyHttpError", () => {
  it.each([
    [429, "Rate limit reached", "rate_limit"],
    [402, "Payment required", "billing"],
    [400, "Your credit balance is too low", "billing"],
    [400, "messages: field required", "other"],
    [401, "Invalid API Key", "auth"],
    [500, "Internal error", "other"],
    [undefined, "fetch failed", "other"],
  ] as const)("%s %s -> %s", (status, message, kind) => {
    expect(classifyHttpError(status, message)).toBe(kind);
  });
});

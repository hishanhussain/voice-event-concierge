import { APIConnectionError, APIConnectionTimeoutError } from "groq-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  AnthropicProvider,
  toAnthropicMessages,
  toAnthropicTools,
  type AnthropicMessagesClient,
} from "@/lib/llm/anthropic";
import { GroqProvider, toGroqMessages, toGroqTools, type GroqChatClient } from "@/lib/llm/groq";
import { createLlmProvider, FallbackLlmProvider } from "@/lib/llm/provider";
import {
  classifyHttpError,
  LlmError,
  MAX_OUTPUT_TOKENS,
  parseToolArguments,
  type LlmEvent,
  type LlmMessage,
  type LlmProvider,
  type ToolSpec,
} from "@/lib/llm/types";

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

  it("retries once when the connection fails before the stream opens", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const { client, create } = fakeGroq(async () => {
      calls += 1;
      if (calls === 1) throw new APIConnectionError({ message: "Connection error." });
      return fromArray([{ choices: [{ delta: { content: "Hall B [3]." } }] }]);
    });
    const groq = new GroqProvider({ apiKey: "k", model: "m", client });
    const events = await collect(groq.stream(request));
    expect(events[0]).toEqual({ type: "text", text: "Hall B [3]." });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("does not retry a timeout (Groq may have done the work)", async () => {
    const { client, create } = fakeGroq(async () => {
      throw new APIConnectionTimeoutError();
    });
    const groq = new GroqProvider({ apiKey: "k", model: "m", client });
    await expect(collect(groq.stream(request))).rejects.toBeInstanceOf(LlmError);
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

  it("picks Groq by default, with no fallback when ANTHROPIC_API_KEY is empty", () => {
    const llm = createLlmProvider({ ...base, LLM_PROVIDER: "groq" });
    expect(llm.name).toBe("groq");
    expect(llm.model).toBe("openai/gpt-oss-120b");
    expect(llm.fallback).toBeNull();
  });

  it("adds Anthropic as Groq's fallback only when its key is set", () => {
    const llm = createLlmProvider({ ...base, LLM_PROVIDER: "groq", ANTHROPIC_API_KEY: "sk-ant" });
    expect(llm.name).toBe("groq");
    expect(llm.fallback).toMatchObject({ name: "anthropic", model: "claude-haiku-5-5" });
  });

  it("picks Anthropic when asked and a key is set, with Groq as fallback", () => {
    const llm = createLlmProvider({ ...base, LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant" });
    expect(llm.name).toBe("anthropic");
    expect(llm.model).toBe("claude-haiku-5-5");
    expect(llm.fallback).toMatchObject({ name: "groq", model: "openai/gpt-oss-120b" });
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

describe("FallbackLlmProvider", () => {
  const groqFails = (status: number, message: string) =>
    new GroqProvider({
      apiKey: "gsk_test",
      model: "openai/gpt-oss-120b",
      client: {
        chat: {
          completions: {
            create: vi.fn(async () => {
              throw httpError(status, message);
            }),
          },
        },
      } as unknown as GroqChatClient,
    });

  function claudeAnswers(text: string) {
    const create = vi.fn(async () =>
      fromArray([
        { type: "message_start", message: { usage: { input_tokens: 650, output_tokens: 1 } } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
      ]),
    );
    const provider = new AnthropicProvider({
      apiKey: "sk-ant-test",
      model: "claude-haiku-5-5",
      client: { messages: { create } } as unknown as AnthropicMessagesClient,
    });
    return { provider, create };
  }

  /** A provider that yields `events`, then throws `error` if given. */
  function scripted(name: "groq" | "anthropic", events: LlmEvent[], error?: Error): LlmProvider & { calls: number } {
    return {
      name,
      model: `${name}-model`,
      calls: 0,
      async *stream() {
        this.calls += 1;
        for (const e of events) yield e;
        if (error) throw error;
      },
    };
  }

  it.each([
    [429, "Rate limit reached for model openai/gpt-oss-120b on requests per day (RPD)", "rate_limit"],
    [402, "Payment required", "billing"],
  ] as const)("a mocked %i from Groq falls back to Anthropic and says so first", async (status, message, reason) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const claude = claudeAnswers("Lunch is in the Food Court [1].");
    const llm = new FallbackLlmProvider(groqFails(status, message), claude.provider);

    const events = await collect(llm.stream(request));

    // A daily-limit message gets the groq_daily_limit prefix, so daily hits are easy to count.
    const logged = status === 429 ? `groq_daily_limit: ${message}` : message;
    expect(events).toEqual([
      { type: "fallback", from: "groq", provider: "anthropic", model: "claude-haiku-5-5", reason, message: logged },
      { type: "text", text: "Lunch is in the Food Court [1]." },
      { type: "final", inputTokens: 650, outputTokens: 9 },
    ]);
    expect(claude.create).toHaveBeenCalledTimes(1);
    const [params] = claude.create.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params).toMatchObject({ system: request.system, messages: request.messages });
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/LLM fallback: groq/));
    vi.restoreAllMocks();
  });

  it("a billing error is also reported loudly for the developer", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const llm = new FallbackLlmProvider(groqFails(402, "Payment required"), null);

    await expect(collect(llm.stream(request))).rejects.toMatchObject({ kind: "billing" });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/billing error from groq/));
    vi.restoreAllMocks();
  });

  it("with no fallback key, a Groq 429 is thrown as rate_limit (the route then says busy)", async () => {
    const llm = createLlmProvider({
      LLM_PROVIDER: "groq",
      GROQ_API_KEY: "gsk_test",
      GROQ_LLM_MODEL: "openai/gpt-oss-120b",
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_MODEL: "claude-haiku-5-5",
    });
    const primary = groqFails(429, "Rate limit reached");
    const wrapped = new FallbackLlmProvider(primary, llm.fallback);

    await expect(collect(wrapped.stream(request))).rejects.toMatchObject({
      kind: "rate_limit",
      provider: "groq",
      status: 429,
    });
  });

  it.each([
    [401, "Invalid API Key"],
    [500, "Internal server error"],
  ])("does not fall back on a %i", async (status, message) => {
    const fallback = scripted("anthropic", [{ type: "text", text: "never" }]);
    const llm = new FallbackLlmProvider(groqFails(status, message), fallback);

    await expect(collect(llm.stream(request))).rejects.toMatchObject({ provider: "groq", status });
    expect(fallback.calls).toBe(0);
  });

  it("does not fall back once text has started", async () => {
    const primary = scripted(
      "groq",
      [{ type: "text", text: "Lunch is " }],
      new LlmError("groq", "rate_limit", "Rate limit reached", { status: 429 }),
    );
    const fallback = scripted("anthropic", [{ type: "text", text: "never" }]);
    const llm = new FallbackLlmProvider(primary, fallback);

    const seen: LlmEvent[] = [];
    await expect(
      (async () => {
        for await (const e of llm.stream(request)) seen.push(e);
      })(),
    ).rejects.toMatchObject({ kind: "rate_limit" });
    expect(seen).toEqual([{ type: "text", text: "Lunch is " }]);
    expect(fallback.calls).toBe(0);
  });

  it("does not fall back when the visitor has gone (request aborted)", async () => {
    const controller = new AbortController();
    controller.abort();
    const fallback = scripted("anthropic", [{ type: "text", text: "never" }]);
    const llm = new FallbackLlmProvider(groqFails(429, "Rate limit reached"), fallback);

    await expect(collect(llm.stream({ ...request, signal: controller.signal }))).rejects.toMatchObject({
      kind: "rate_limit",
    });
    expect(fallback.calls).toBe(0);
  });

  it("when the fallback is at its limit too, throws the fallback's error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fallback = scripted(
      "anthropic",
      [],
      Object.assign(new Error("rate_limit_error: Number of requests has exceeded your rate limit"), { status: 429 }),
    );
    const llm = new FallbackLlmProvider(groqFails(429, "Rate limit reached"), fallback);

    const seen: LlmEvent[] = [];
    await expect(
      (async () => {
        for await (const e of llm.stream(request)) seen.push(e);
      })(),
    ).rejects.toMatchObject({ kind: "rate_limit", provider: "anthropic" });
    expect(seen.map((e) => e.type)).toEqual(["fallback"]);
    expect(fallback.calls).toBe(1);
    vi.restoreAllMocks();
  });

  it("passes a successful primary stream through untouched", async () => {
    const primary = scripted("groq", [
      { type: "text", text: "Hi" },
      { type: "final", inputTokens: 1, outputTokens: 1 },
    ]);
    const fallback = scripted("anthropic", []);
    const llm = new FallbackLlmProvider(primary, fallback);

    expect(await collect(llm.stream(request))).toEqual([
      { type: "text", text: "Hi" },
      { type: "final", inputTokens: 1, outputTokens: 1 },
    ]);
    expect(fallback.calls).toBe(0);
  });
});

describe("tools in both provider formats", () => {
  const tools: ToolSpec[] = [
    {
      name: "find_exhibitor",
      description: "Look up exhibitors.",
      parameters: { type: "object", properties: { name: { type: "string" } } },
    },
  ];
  /** One full tool round in the neutral format. */
  const conversation: LlmMessage[] = [
    { role: "user", content: "Where is Lumen Displays?" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "call_1", name: "find_exhibitor", input: { name: "Lumen" } },
        { id: "call_2", name: "find_exhibitor", input: { booth: "B04" } },
      ],
    },
    { role: "tool", toolCallId: "call_1", name: "find_exhibitor", content: "[3] (exhibitors.csv, E14)\nLumen Displays" },
    { role: "tool", toolCallId: "call_2", name: "find_exhibitor", content: "[3] (exhibitors.csv, E14)\nLumen Displays" },
  ];

  it("Groq: function tools, assistant tool_calls with JSON arguments, tool messages", () => {
    expect(toGroqTools(tools)).toEqual([
      {
        type: "function",
        function: {
          name: "find_exhibitor",
          description: "Look up exhibitors.",
          parameters: { type: "object", properties: { name: { type: "string" } } },
        },
      },
    ]);
    expect(toGroqMessages("sys", conversation)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "Where is Lumen Displays?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "find_exhibitor", arguments: '{"name":"Lumen"}' } },
          { id: "call_2", type: "function", function: { name: "find_exhibitor", arguments: '{"booth":"B04"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "[3] (exhibitors.csv, E14)\nLumen Displays" },
      { role: "tool", tool_call_id: "call_2", content: "[3] (exhibitors.csv, E14)\nLumen Displays" },
    ]);
  });

  it("Anthropic: input_schema tools, tool_use blocks, results grouped in one user turn", () => {
    expect(toAnthropicTools(tools)).toEqual([
      {
        name: "find_exhibitor",
        description: "Look up exhibitors.",
        input_schema: { type: "object", properties: { name: { type: "string" } } },
      },
    ]);
    expect(toAnthropicMessages(conversation)).toEqual([
      { role: "user", content: "Where is Lumen Displays?" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "find_exhibitor", input: { name: "Lumen" } },
          { type: "tool_use", id: "call_2", name: "find_exhibitor", input: { booth: "B04" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "[3] (exhibitors.csv, E14)\nLumen Displays" },
          { type: "tool_result", tool_use_id: "call_2", content: "[3] (exhibitors.csv, E14)\nLumen Displays" },
        ],
      },
    ]);
  });

  it("Anthropic keeps text written before a tool call as a text block", () => {
    const [, assistant] = toAnthropicMessages([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Let me check.", toolCalls: [{ id: "t1", name: "find_sessions", input: {} }] },
    ]);
    expect(assistant?.content).toEqual([
      { type: "text", text: "Let me check." },
      { type: "tool_use", id: "t1", name: "find_sessions", input: {} },
    ]);
  });

  it("Groq streams tool calls in pieces and gives one tool_calls event before final", async () => {
    const create = vi.fn(async () =>
      fromArray([
        { choices: [{ delta: { role: "assistant", tool_calls: [{ index: 0, id: "fc_1", type: "function", function: { name: "find_sessions", arguments: "" } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"day":1,' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"after":"14:00"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: "fc_2", function: { name: "get_directions", arguments: '{"to":"Room 1"}' } }] } }] },
        { choices: [{ delta: {} }], x_groq: { usage: { prompt_tokens: 900, completion_tokens: 25 } } },
      ]),
    );
    const groq = new GroqProvider({
      apiKey: "k",
      model: "openai/gpt-oss-120b",
      client: { chat: { completions: { create } } } as unknown as GroqChatClient,
    });

    const events = await collect(groq.stream({ ...request, tools, toolChoice: "auto" }));

    expect(events).toEqual([
      {
        type: "tool_calls",
        calls: [
          { id: "fc_1", name: "find_sessions", input: { day: 1, after: "14:00" } },
          { id: "fc_2", name: "get_directions", input: { to: "Room 1" } },
        ],
      },
      { type: "final", inputTokens: 900, outputTokens: 25 },
    ]);
    const [params] = create.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params.tool_choice).toBe("auto");
    expect(params.tools).toEqual(toGroqTools(tools));
  });

  it("Groq sends tool_choice none on the forced final round", async () => {
    const create = vi.fn(async () => fromArray([{ choices: [{ delta: { content: "Hall B [3]." } }] }]));
    const groq = new GroqProvider({
      apiKey: "k",
      model: "m",
      client: { chat: { completions: { create } } } as unknown as GroqChatClient,
    });
    await collect(groq.stream({ ...request, tools, toolChoice: "none" }));
    const [params] = create.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params.tool_choice).toBe("none");
  });

  it("Groq sends no tools key when there are no tools", async () => {
    const create = vi.fn(async () => fromArray([{ choices: [{ delta: { content: "Hi" } }] }]));
    const groq = new GroqProvider({
      apiKey: "k",
      model: "m",
      client: { chat: { completions: { create } } } as unknown as GroqChatClient,
    });
    await collect(groq.stream(request));
    const [params] = create.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params).not.toHaveProperty("tools");
    expect(params).not.toHaveProperty("tool_choice");
  });

  it("Anthropic streams tool_use input JSON and gives one tool_calls event before final", async () => {
    const create = vi.fn(async () =>
      fromArray([
        { type: "message_start", message: { usage: { input_tokens: 800, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "find_exhibitor", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"name":' } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"Lumen"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
        { type: "message_stop" },
      ]),
    );
    const claude = new AnthropicProvider({
      apiKey: "k",
      model: "claude-haiku-5-5",
      client: { messages: { create } } as unknown as AnthropicMessagesClient,
    });

    const events = await collect(claude.stream({ ...request, tools, toolChoice: "auto" }));

    expect(events).toEqual([
      { type: "tool_calls", calls: [{ id: "toolu_1", name: "find_exhibitor", input: { name: "Lumen" } }] },
      { type: "final", inputTokens: 800, outputTokens: 20 },
    ]);
    const [params] = create.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params.tool_choice).toEqual({ type: "auto" });
    expect(params.tools).toEqual(toAnthropicTools(tools));
  });

  it("parseToolArguments: empty is {}, bad JSON is passed on as text for zod to reject", () => {
    expect(parseToolArguments("")).toEqual({});
    expect(parseToolArguments('{"to":"Room 1"}')).toEqual({ to: "Room 1" });
    expect(parseToolArguments("{to: Room 1")).toBe("{to: Room 1");
  });
});

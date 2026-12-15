import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmbedError } from "@/lib/embed/types";
import { LlmError, type LlmEvent, type LlmProvider, type LlmRequest } from "@/lib/llm/types";

// Embeddings, the LLM and Supabase are mocked; lib/search.ts and lib/log.ts run
// for real against the fake Supabase client.
const mocks = vi.hoisted(() => ({
  embedQuery: vi.fn(),
  llm: undefined as unknown as LlmProvider,
  rpc: vi.fn(),
  insert: vi.fn(),
}));

vi.mock("@/lib/embed/provider", () => ({ embedQuery: mocks.embedQuery }));
vi.mock("@/lib/llm/provider", () => ({ getLlmProvider: () => mocks.llm }));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({ rpc: mocks.rpc, from: () => ({ insert: mocks.insert }) }),
}));

const { POST } = await import("@/app/api/chat/route");

const ROWS = [
  { id: 11, source_file: "agenda.csv", source_ref: "D1-07", content: "12:30 Lunch, Food Court, Hall B", score: 0.0328 },
  { id: 42, source_file: "faqs.md", source_ref: "FAQ 3", content: "Lunch is included with every pass.", score: 0.0161 },
];

type SseEvent = { event: string; data: Record<string, unknown> };

function parseSse(body: string): SseEvent[] {
  return body
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1] ?? "";
      const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? "null") as Record<string, unknown>;
      return { event, data };
    });
}

function fakeLlm(events: LlmEvent[] | Error): LlmProvider & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    name: "groq",
    model: "openai/gpt-oss-120b",
    calls,
    async *stream(request) {
      calls.push(request);
      if (events instanceof Error) throw events;
      for (const e of events) yield e;
    },
  };
}

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

async function ask(body: unknown): Promise<SseEvent[]> {
  const res = await post(body);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
  return parseSse(await res.text());
}

function loggedRow(): Record<string, unknown> {
  expect(mocks.insert).toHaveBeenCalledTimes(1);
  return mocks.insert.mock.calls[0]?.[0] as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.embedQuery.mockResolvedValue({ embedding: [0.1, 0.2], provider: "voyage", model: "voyage-4", ms: 120 });
  mocks.rpc.mockResolvedValue({ data: ROWS, error: null });
  mocks.insert.mockResolvedValue({ error: null });
  mocks.llm = fakeLlm([
    { type: "text", text: "Lunch is at the Food Court, " },
    { type: "text", text: "Hall B [1]." },
    { type: "final", inputTokens: 900, outputTokens: 30 },
  ]);
});

describe("POST /api/chat", () => {
  it("streams sources first, then text, then done with timings, tokens and provider", async () => {
    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.map((e) => e.event)).toEqual(["sources", "text", "text", "done"]);
    expect(events[0]?.data.passages).toEqual([
      { n: 1, file: "agenda.csv", ref: "D1-07", content: ROWS[0]?.content, score: 0.0328 },
      { n: 2, file: "faqs.md", ref: "FAQ 3", content: ROWS[1]?.content, score: 0.0161 },
    ]);
    expect(events.filter((e) => e.event === "text").map((e) => e.data.text).join("")).toBe(
      "Lunch is at the Food Court, Hall B [1].",
    );
    const done = events[3]?.data;
    expect(done).toMatchObject({
      tokens: { input: 900, output: 30 },
      provider: "groq",
      model: "openai/gpt-oss-120b",
      timings: { embed_ms: 120 },
    });
    const timings = done?.timings as Record<string, number>;
    for (const key of ["search_ms", "llm_first_token_ms", "total_ms"]) {
      expect(timings[key]).toBeTypeOf("number");
    }
  });

  it("calls hybrid_search for the top 6 and sends numbered passages to the LLM", async () => {
    await ask({ question: "Where is lunch on day 1?" });

    expect(mocks.embedQuery).toHaveBeenCalledWith("Where is lunch on day 1?", expect.anything());
    expect(mocks.rpc).toHaveBeenCalledWith("hybrid_search", {
      query_embedding: [0.1, 0.2],
      query_text: "Where is lunch on day 1?",
      match_count: 6,
    });
    const llm = mocks.llm as ReturnType<typeof fakeLlm>;
    const user = llm.calls[0]?.messages.at(-1);
    expect(user?.role).toBe("user");
    expect(user?.content).toContain("[1] (agenda.csv, D1-07)\n12:30 Lunch, Food Court, Hall B");
    expect(user?.content).toContain("[2] (faqs.md, FAQ 3)");
    expect(user?.content).toContain("Question: Where is lunch on day 1?");
    expect(llm.calls[0]?.system).toMatch(/Answer in English/);
  });

  it("writes one request_log row with timings, tokens, provider and model, and no question text", async () => {
    await ask({ question: "Where is lunch on day 1?" });

    const row = loggedRow();
    expect(row).toMatchObject({
      lang: "en",
      provider: "groq",
      model: "openai/gpt-oss-120b",
      input_tokens: 900,
      output_tokens: 30,
      embed_ms: 120,
      error: null,
    });
    for (const key of ["search_ms", "first_token_ms", "total_ms"]) {
      expect(row[key]).toBeTypeOf("number");
    }
    expect(JSON.stringify(row)).not.toContain("lunch");
  });

  it("answers an Arabic question in Arabic and logs lang ar", async () => {
    await ask({ question: "أين غرفة الصلاة؟" });

    const llm = mocks.llm as ReturnType<typeof fakeLlm>;
    expect(llm.calls[0]?.system).toMatch(/Answer in Arabic/);
    expect(loggedRow().lang).toBe("ar");
  });

  it("passes up to 6 history turns before the current question", async () => {
    const history = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello! How can I help?" },
    ];
    await ask({ question: "Where is lunch on day 1?", history });

    const llm = mocks.llm as ReturnType<typeof fakeLlm>;
    expect(llm.calls[0]?.messages.slice(0, 2)).toEqual(history);
    expect(llm.calls[0]?.messages).toHaveLength(3);
  });

  it("on a Groq 429 sends sources, then a clear rate_limited error event, and logs it", async () => {
    mocks.llm = fakeLlm(
      new LlmError("groq", "rate_limit", "Rate limit reached on requests per day (RPD)", { status: 429 }),
    );

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.map((e) => e.event)).toEqual(["sources", "error"]);
    expect(events[1]?.data).toEqual({
      code: "rate_limited",
      message: expect.stringMatching(/usage limit/) as unknown,
    });
    const row = loggedRow();
    expect(row.error).toMatch(/^rate_limited: Rate limit reached/);
    expect(row.provider).toBe("groq");
    expect(row.total_ms).toBeTypeOf("number");
  });

  it("reports an embedding rate limit as an error event before any sources", async () => {
    mocks.embedQuery.mockRejectedValue(new EmbedError("voyage", "rate_limit", "voyage: HTTP 429", 429));

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.map((e) => e.event)).toEqual(["error"]);
    expect(events[0]?.data.code).toBe("rate_limited");
    expect(loggedRow().error).toMatch(/^rate_limited: voyage: HTTP 429/);
  });

  it("reports a search failure as search_failed", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: "function hybrid_search does not exist" } });

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.map((e) => e.event)).toEqual(["error"]);
    expect(events[0]?.data.code).toBe("search_failed");
    expect(loggedRow().error).toMatch(/^search_failed: hybrid_search failed/);
  });

  it("still finishes the answer when the log insert fails", async () => {
    mocks.insert.mockResolvedValue({ error: { message: "relation does not exist" } });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.at(-1)?.event).toBe("done");
    spy.mockRestore();
  });

  it.each([
    ["an empty question", { question: "   " }],
    ["a question over 500 characters", { question: "a".repeat(501) }],
    ["more than 6 history turns", { question: "q", history: Array(7).fill({ role: "user", content: "x" }) }],
    ["an unknown lang", { question: "q", lang: "fr" }],
    ["a body that is not JSON", "not json"],
  ])("rejects %s with 400 and { error }", async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.any(String) as unknown });
    expect(mocks.embedQuery).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});

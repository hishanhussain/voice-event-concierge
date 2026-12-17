import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmbedError } from "@/lib/embed/types";
import { BUSY_ANSWER, HELP_DESK_ANSWER } from "@/lib/llm/prompts";
import { LlmError, type LlmEvent, type LlmProvider, type LlmRequest } from "@/lib/llm/types";
import { MIN_TOP_SIMILARITY } from "@/lib/search";
import { MAX_CALLS_PER_ROUND, MAX_TOOL_ROUNDS } from "@/lib/tools";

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
  getSupabase: () => ({
    rpc: mocks.rpc,
    // request_log gets insert; tools reading a table get a query builder that fails loudly.
    from: (table: string) =>
      table === "request_log"
        ? { insert: mocks.insert }
        : {
            select: () => {
              throw new Error(`unexpected read of ${table} in this test`);
            },
          },
  }),
}));

const { POST } = await import("@/app/api/chat/route");

const ROWS = [
  { id: 11, source_file: "agenda.csv", source_ref: "D1-07", content: "12:30 Lunch, Food Court, Hall B", score: 0.0328, similarity: 0.565 },
  { id: 42, source_file: "faqs.md", source_ref: "FAQ 3", content: "Lunch is included with every pass.", score: 0.0161, similarity: 0.41 },
];

/** What hybrid_search returns for "Who won the football match last night?" (similarity 0.139). */
const OFF_TOPIC_ROWS = [
  { id: 77, source_file: "agenda.csv", source_ref: "D2-09", content: "Startup pitch round 2", score: 0.0303, similarity: 0.139 },
  { id: 78, source_file: "faqs.md", source_ref: "FAQ 8", content: "The venue is step-free.", score: 0.0161, similarity: 0.102 },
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
      { n: 1, file: "agenda.csv", ref: "D1-07", content: ROWS[0]?.content, score: 0.0328, similarity: 0.565 },
      { n: 2, file: "faqs.md", ref: "FAQ 3", content: ROWS[1]?.content, score: 0.0161, similarity: 0.41 },
    ]);
    expect(events.filter((e) => e.event === "text").map((e) => e.data.text).join("")).toBe(
      "Lunch is at the Food Court, Hall B [1].",
    );
    const done = events[3]?.data;
    expect(done).toMatchObject({
      answer_kind: "llm",
      top_similarity: 0.565,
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
      answer_kind: "llm",
      top_similarity: 0.565,
    });
    for (const key of ["search_ms", "first_token_ms", "total_ms"]) {
      expect(row[key]).toBeTypeOf("number");
    }
    expect(JSON.stringify(row)).not.toContain("lunch");
  });

  it("gives the row a random request_id and sends the same id in done, for first_audio_ms", async () => {
    const events = await ask({ question: "Where is lunch on day 1?" });
    const done = events.find((e) => e.event === "done")?.data as { request_id?: string };
    const row = loggedRow();
    expect(row.request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(done.request_id).toBe(row.request_id);
  });

  it("logs stt_ms for a spoken question, and null for a typed one", async () => {
    await ask({ question: "When are the closing remarks?", stt_ms: 412 });
    expect(loggedRow().stt_ms).toBe(412);

    mocks.insert.mockClear();
    await ask({ question: "When are the closing remarks?" });
    expect(loggedRow().stt_ms).toBeNull();
  });

  it("rejects a bad stt_ms with 400", async () => {
    const res = await post({ question: "When are the closing remarks?", stt_ms: -5 });
    expect(res.status).toBe(400);
  });

  it("searches without Arabic diacritics but gives the model the question as asked", async () => {
    await ask({ question: "مَتَى الْكَلِمَةُ الْخِتَامِيَّةُ؟" });

    expect(mocks.embedQuery).toHaveBeenCalledWith("متى الكلمة الختامية؟", expect.anything());
    expect(mocks.rpc).toHaveBeenCalledWith("hybrid_search", expect.objectContaining({ query_text: "متى الكلمة الختامية؟" }));
    const llm = mocks.llm as ReturnType<typeof fakeLlm>;
    expect(llm.calls[0]?.messages.at(-1)?.content).toContain("مَتَى الْكَلِمَةُ الْخِتَامِيَّةُ؟");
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

  it("searches a follow-up together with the visitor's previous question", async () => {
    const history = [
      { role: "user", content: "I want to book a seat in the workshop" },
      { role: "assistant", content: "There are two workshops. Which one would you like?" },
    ];
    await ask({ question: "The second one, please", history });

    const searched = "I want to book a seat in the workshop\nThe second one, please";
    expect(mocks.embedQuery).toHaveBeenCalledWith(searched, expect.anything());
    expect(mocks.rpc).toHaveBeenCalledWith("hybrid_search", expect.objectContaining({ query_text: searched }));
    const llm = mocks.llm as ReturnType<typeof fakeLlm>;
    expect(llm.calls[0]?.messages.at(-1)?.content).toContain("Question: The second one, please");
  });

  it.each([
    ["en", "Where is lunch on day 1?"],
    ["ar", "أين الغداء في اليوم الأول؟"],
  ] as const)("on a Groq 429 with no fallback, answers 'busy' in %s and logs it", async (lang, question) => {
    mocks.llm = fakeLlm(
      new LlmError("groq", "rate_limit", "Rate limit reached on requests per day (RPD)", { status: 429 }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});

    const events = await ask({ question });

    expect(events.map((e) => e.event)).toEqual(["sources", "text", "done"]);
    expect(events[1]?.data.text).toBe(BUSY_ANSWER[lang]);
    expect(events[2]?.data).toMatchObject({ answer_kind: "busy", provider: "groq" });
    const row = loggedRow();
    expect(row).toMatchObject({ answer_kind: "busy", provider: "groq", lang });
    expect(row.error).toMatch(/^rate_limited: Rate limit reached/);
    expect(row.total_ms).toBeTypeOf("number");
    vi.restoreAllMocks();
  });

  it("answers 'busy' on an embedding rate limit, before any sources", async () => {
    mocks.embedQuery.mockRejectedValue(new EmbedError("voyage", "rate_limit", "voyage: HTTP 429", 429));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.map((e) => e.event)).toEqual(["text", "done"]);
    expect(events[0]?.data.text).toBe(BUSY_ANSWER.en);
    expect(loggedRow()).toMatchObject({ answer_kind: "busy" });
    expect(loggedRow().error).toMatch(/^rate_limited: voyage: HTTP 429/);
    vi.restoreAllMocks();
  });

  it("logs the provider that actually answered after a fallback", async () => {
    mocks.llm = fakeLlm([
      {
        type: "fallback",
        from: "groq",
        provider: "anthropic",
        model: "claude-haiku-5-5",
        reason: "rate_limit",
        message: "Rate limit reached on requests per day (RPD)",
      },
      { type: "text", text: "Lunch is in the Food Court [1]." },
      { type: "final", inputTokens: 650, outputTokens: 9 },
    ]);

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.map((e) => e.event)).toEqual(["sources", "text", "done"]);
    expect(events[2]?.data).toMatchObject({
      answer_kind: "llm_fallback",
      provider: "anthropic",
      model: "claude-haiku-5-5",
    });
    const row = loggedRow();
    expect(row).toMatchObject({
      answer_kind: "llm_fallback",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      output_tokens: 9,
    });
    expect(row.error).toMatch(/^fallback: groq rate_limit: Rate limit reached/);
  });

  it("answers in the visitor's language when an error event is sent", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: "boom" } });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const events = await ask({ question: "أين الغداء؟" });

    expect(events[0]?.data).toEqual({ code: "search_failed", message: expect.stringMatching(/البحث/) as unknown });
    vi.restoreAllMocks();
  });

  it("reports a search failure as search_failed", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: "function hybrid_search does not exist" } });

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(events.map((e) => e.event)).toEqual(["error"]);
    expect(events[0]?.data.code).toBe("search_failed");
    expect(loggedRow().error).toMatch(/^search_failed: hybrid_search failed/);
  });

  describe("low-score guard", () => {
    it.each([
      ["en", "Who won the football match last night?"],
      ["ar", "من فاز في مباراة كرة القدم أمس؟"],
    ] as const)("skips the LLM and gives the Help Desk answer in %s", async (lang, question) => {
      mocks.rpc.mockResolvedValue({ data: OFF_TOPIC_ROWS, error: null });

      const events = await ask({ question });

      expect(events.map((e) => e.event)).toEqual(["sources", "text", "done"]);
      expect(events[0]?.data.passages).toEqual([]);
      expect(events[1]?.data.text).toBe(HELP_DESK_ANSWER[lang]);
      expect(events[2]?.data).toMatchObject({
        answer_kind: "help_desk",
        top_similarity: 0.139,
        provider: null,
        model: null,
        tokens: { input: null, output: null },
      });
      expect((mocks.llm as ReturnType<typeof fakeLlm>).calls).toHaveLength(0);
      expect(loggedRow()).toMatchObject({
        lang,
        answer_kind: "help_desk",
        top_similarity: 0.139,
        provider: null,
        model: null,
        error: null,
      });
    });

    it("gives the Help Desk answer when search finds nothing", async () => {
      mocks.rpc.mockResolvedValue({ data: [], error: null });

      const events = await ask({ question: "Where is lunch on day 1?" });

      expect(events[1]?.data.text).toBe(HELP_DESK_ANSWER.en);
      expect(loggedRow()).toMatchObject({ answer_kind: "help_desk", top_similarity: null });
    });

    it("calls the LLM when the best passage is exactly at the threshold", async () => {
      mocks.rpc.mockResolvedValue({
        data: [{ ...OFF_TOPIC_ROWS[0], similarity: MIN_TOP_SIMILARITY }],
        error: null,
      });

      const events = await ask({ question: "Can you recommend a hotel nearby?" });

      expect(events.at(-1)?.data.answer_kind).toBe("llm");
      expect((mocks.llm as ReturnType<typeof fakeLlm>).calls).toHaveLength(1);
    });

    it("puts the I-don't-know rule with the exact Help Desk sentence in the prompt", async () => {
      await ask({ question: "أين الغداء في اليوم الأول؟" });
      const system = (mocks.llm as ReturnType<typeof fakeLlm>).calls[0]?.system ?? "";
      expect(system).toContain(HELP_DESK_ANSWER.ar);
      expect(system).toMatch(/Never guess .*time, price, name, room/);
    });
  });

  it.each([
    ["Where is lunch on day 1?", "en", '"03:30 PM"'],
    ["أين الغداء في اليوم الأول؟", "ar", '"03:30 م"'],
  ] as const)("tells the model to write times as 12-hour HH:MM, never in words (%s)", async (question, _lang, example) => {
    await ask({ question });
    const system = (mocks.llm as ReturnType<typeof fakeLlm>).calls[0]?.system ?? "";
    expect(system).toContain(example);
    expect(system).toMatch(/Never write a time\s+in words/);
    expect(system).not.toMatch(/Spell times/);
  });

  it("follows the question's language, not the UI toggle", async () => {
    await ask({ question: "Where is lunch on day 1?", lang: "ar" });
    expect((mocks.llm as ReturnType<typeof fakeLlm>).calls[0]?.system).toMatch(/Answer in English/);
    expect(loggedRow().lang).toBe("en");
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

describe("POST /api/chat tool loop", () => {
  /** A fake LLM that plays one scripted round per call (the last round repeats). */
  function scriptedLlm(rounds: (LlmEvent[] | Error)[]): LlmProvider & { calls: LlmRequest[] } {
    const calls: LlmRequest[] = [];
    return {
      name: "groq",
      model: "openai/gpt-oss-120b",
      calls,
      async *stream(request) {
        // Copy: the route keeps appending to the same messages array.
        calls.push({ ...request, messages: [...request.messages] });
        const round = rounds[Math.min(calls.length - 1, rounds.length - 1)];
        if (round instanceof Error) throw round;
        for (const e of round ?? []) yield e;
      },
    };
  }
  const toolRound = (...calls: { name: string; input: unknown }[]): LlmEvent[] => [
    { type: "tool_calls", calls: calls.map((c, i) => ({ id: `call_${i}`, ...c })) },
    { type: "final", inputTokens: 1000, outputTokens: 20 },
  ];
  const answerRound = (text: string): LlmEvent[] => [
    { type: "text", text },
    { type: "final", inputTokens: 1200, outputTokens: 15 },
  ];

  it("runs a tool, numbers its result after the passages and lets the answer cite it", async () => {
    const llm = scriptedLlm([
      toolRound({ name: "find_exhibitor", input: { name: "Lumen Displays" } }),
      answerRound("Lumen Displays is at booth B04 in Hall B [3]."),
    ]);
    mocks.llm = llm;

    const events = await ask({ question: "Where is Lumen Displays?" });

    expect(events.map((e) => e.event)).toEqual(["sources", "sources", "text", "done"]);
    const second = events[1]?.data.passages as Record<string, unknown>[];
    expect(second).toHaveLength(3);
    expect(second[2]).toMatchObject({ n: 3, file: "exhibitors.csv", ref: "E14", score: null, similarity: null });
    expect(second[2]?.content).toContain("Lumen Displays (Hardware) is at booth B04 in Hall B.");

    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[0]?.tools?.map((t) => t.name)).toEqual([
      "find_sessions",
      "find_exhibitor",
      "get_directions",
      "propose_booking",
    ]);
    expect(llm.calls[0]?.toolChoice).toBe("auto");
    const [assistant, tool] = llm.calls[1]?.messages.slice(-2) ?? [];
    expect(assistant).toMatchObject({ role: "assistant", toolCalls: [{ id: "call_0", name: "find_exhibitor" }] });
    expect(tool).toMatchObject({ role: "tool", toolCallId: "call_0", name: "find_exhibitor" });
    expect(tool?.content).toContain("[3] (exhibitors.csv, E14)");

    expect(events[3]?.data).toMatchObject({
      answer_kind: "llm",
      tool_calls: ["find_exhibitor"],
      tokens: { input: 2200, output: 35 },
    });
    expect(loggedRow()).toMatchObject({ tool_calls: ["find_exhibitor"], input_tokens: 2200, output_tokens: 35 });
  });

  it("logs an empty tool_calls list when no tool was used", async () => {
    await ask({ question: "Where is lunch on day 1?" });
    expect(loggedRow().tool_calls).toEqual([]);
  });

  it("gives a tool result that is already a search passage the same number, with no new sources event", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ id: 50, source_file: "exhibitors.csv", source_ref: "E14", content: "Lumen Displays, booth B04", score: 0.03, similarity: 0.6 }],
      error: null,
    });
    const llm = scriptedLlm([toolRound({ name: "find_exhibitor", input: { booth: "B04" } }), answerRound("Booth B04 [1].")]);
    mocks.llm = llm;

    const events = await ask({ question: "Where is Lumen Displays?" });

    expect(events.map((e) => e.event)).toEqual(["sources", "text", "done"]);
    expect(llm.calls[1]?.messages.at(-1)?.content).toContain("[1] (exhibitors.csv, E14)");
  });

  it(`stops after ${MAX_TOOL_ROUNDS} tool rounds and forces a final answer with tool_choice none`, async () => {
    const llm = scriptedLlm([
      toolRound({ name: "find_exhibitor", input: { name: "Lumen" } }),
      toolRound({ name: "find_exhibitor", input: { name: "Kiosklab" } }),
      toolRound({ name: "find_exhibitor", input: { name: "Soukbot" } }),
      // A model that ignores tool_choice none and asks again: the call is not run.
      toolRound({ name: "find_exhibitor", input: { name: "Parcelpoint" } }),
    ]);
    mocks.llm = llm;

    const events = await ask({ question: "Where are all the booths?" });

    expect(llm.calls).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(llm.calls.map((c) => c.toolChoice)).toEqual(["auto", "auto", "auto", "none"]);
    expect(loggedRow().tool_calls).toEqual(["find_exhibitor", "find_exhibitor", "find_exhibitor"]);
    // It said nothing at all, so the visitor still hears something.
    expect(events.filter((e) => e.event === "text").map((e) => e.data.text)).toEqual([HELP_DESK_ANSWER.en]);
    expect(events.at(-1)?.event).toBe("done");
  });

  it("answers without tools after a Groq tool_use_failed error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const llm = scriptedLlm([
      new LlmError("groq", "other", '400 {"error":{"code":"tool_use_failed","message":"Failed to call a function"}}', { status: 400 }),
      answerRound("Lunch is in the Food Court [1]."),
    ]);
    mocks.llm = llm;

    const events = await ask({ question: "Where is lunch on day 1?" });

    expect(llm.calls.map((c) => c.toolChoice)).toEqual(["auto", "none"]);
    expect(events.map((e) => e.event)).toEqual(["sources", "text", "done"]);
    expect(events.at(-1)?.data.answer_kind).toBe("llm");
    vi.restoreAllMocks();
  });

  it("sends a bad tool input back to the model as an error, and the answer goes on", async () => {
    const llm = scriptedLlm([
      toolRound({ name: "find_sessions", input: { after: "afternoon" } }),
      answerRound("Lunch is in the Food Court [1]."),
    ]);
    mocks.llm = llm;

    const events = await ask({ question: "What is on in the afternoon?" });

    expect(llm.calls[1]?.messages.at(-1)?.content).toMatch(/^Error: Invalid input: after/);
    expect(events.map((e) => e.event)).toEqual(["sources", "text", "done"]);
    expect(loggedRow().tool_calls).toEqual(["find_sessions"]);
  });

  it(`runs at most ${MAX_CALLS_PER_ROUND} calls in one round and answers the rest with an error`, async () => {
    const many = Array.from({ length: MAX_CALLS_PER_ROUND + 1 }, () => ({ name: "find_exhibitor", input: { booth: "A01" } }));
    const llm = scriptedLlm([toolRound(...many), answerRound("Booth A01 [3].")]);
    mocks.llm = llm;

    await ask({ question: "Who is at booth A01?" });

    const toolTurns = llm.calls[1]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(toolTurns).toHaveLength(MAX_CALLS_PER_ROUND + 1);
    expect(toolTurns.at(-1)?.content).toMatch(/At most 4 tool calls per turn/);
  });

  it("still gives 'busy' when the rate limit hits on a later round", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.llm = scriptedLlm([
      toolRound({ name: "find_exhibitor", input: { name: "Lumen" } }),
      new LlmError("groq", "rate_limit", "Rate limit reached on requests per minute (RPM)", { status: 429 }),
    ]);

    const events = await ask({ question: "Where is Lumen Displays?" });

    expect(events.filter((e) => e.event === "text").map((e) => e.data.text)).toEqual([BUSY_ANSWER.en]);
    expect(loggedRow()).toMatchObject({ answer_kind: "busy", tool_calls: ["find_exhibitor"] });
    vi.restoreAllMocks();
  });
});

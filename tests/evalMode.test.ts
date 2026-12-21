import { beforeEach, describe, expect, it, vi } from "vitest";
import { EVAL_SEARCH_HEADER, EVAL_SECRET_HEADER, evalSearchMode } from "@/lib/evalMode";

const SECRET = "s".repeat(40);

describe("evalSearchMode", () => {
  const headers = (h: Record<string, string>) => new Headers(h);

  it("gives vector only with the right secret", () => {
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: SECRET, [EVAL_SEARCH_HEADER]: "vector" }), SECRET)).toBe("vector");
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: SECRET, [EVAL_SEARCH_HEADER]: " Vector " }), SECRET)).toBe("vector");
  });

  it("falls back to hybrid for a wrong, missing or unconfigured secret", () => {
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: "wrong", [EVAL_SEARCH_HEADER]: "vector" }), SECRET)).toBe("hybrid");
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: `${SECRET}x`, [EVAL_SEARCH_HEADER]: "vector" }), SECRET)).toBe("hybrid");
    expect(evalSearchMode(headers({ [EVAL_SEARCH_HEADER]: "vector" }), SECRET)).toBe("hybrid");
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: "", [EVAL_SEARCH_HEADER]: "vector" }), undefined)).toBe("hybrid");
  });

  it("gives hybrid for hybrid or an unknown mode", () => {
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: SECRET, [EVAL_SEARCH_HEADER]: "hybrid" }), SECRET)).toBe("hybrid");
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: SECRET, [EVAL_SEARCH_HEADER]: "bm25" }), SECRET)).toBe("hybrid");
    expect(evalSearchMode(headers({ [EVAL_SECRET_HEADER]: SECRET }), SECRET)).toBe("hybrid");
  });
});

// The route end to end, with the LLM, embeddings, Supabase and env mocked.
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), insert: vi.fn() }));

vi.mock("@/lib/env", () => ({ getEnv: () => ({ EVAL_SECRET: "s".repeat(40), DEBUG_LOG: false }) }));
vi.mock("@/lib/embed/provider", () => ({
  embedQuery: async () => ({ embedding: [0.1, 0.2], provider: "voyage", model: "voyage-4", ms: 5 }),
}));
vi.mock("@/lib/llm/provider", () => ({
  getLlmProvider: () => ({
    name: "groq",
    model: "openai/gpt-oss-120b",
    async *stream() {
      yield { type: "text", text: "Hall B [1]." };
      yield { type: "final", inputTokens: 10, outputTokens: 3 };
    },
  }),
}));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({ rpc: mocks.rpc, from: () => ({ insert: mocks.insert }) }),
}));

const { POST } = await import("@/app/api/chat/route");

async function ask(extraHeaders: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify({ question: "Where is lunch?" }),
    }),
  );
  const body = await res.text();
  const done = /event: done\ndata: (.+)/.exec(body)?.[1];
  return JSON.parse(done ?? "{}") as Record<string, unknown>;
}

describe("POST /api/chat search mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rpc.mockResolvedValue({
      data: [{ id: 1, source_file: "faqs.md", source_ref: "FAQ 10", content: "Lunch in Hall B", score: 0.016, similarity: 0.6 }],
      error: null,
    });
    mocks.insert.mockResolvedValue({ error: null });
  });

  it("runs vector-only search (no query text) for an eval request with the secret", async () => {
    const done = await ask({ [EVAL_SECRET_HEADER]: SECRET, [EVAL_SEARCH_HEADER]: "vector" });
    expect(mocks.rpc).toHaveBeenCalledWith("hybrid_search", expect.objectContaining({ query_text: "" }));
    expect(done.search).toBe("vector");
  });

  it("ignores the search header without the right secret", async () => {
    const done = await ask({ [EVAL_SECRET_HEADER]: "nope", [EVAL_SEARCH_HEADER]: "vector" });
    expect(mocks.rpc).toHaveBeenCalledWith("hybrid_search", expect.objectContaining({ query_text: "Where is lunch?" }));
    expect(done.search).toBe("hybrid");
  });
});

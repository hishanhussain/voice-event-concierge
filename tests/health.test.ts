import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  single: vi.fn(),
  limited: false,
}));

vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/lib/ratelimit", () => ({ checkRateLimit: async () => !mocks.limited }));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    from: () => ({ select: () => ({ limit: () => ({ single: mocks.single }) }) }),
    rpc: mocks.rpc,
  }),
}));

const { GET } = await import("@/app/api/health/route");
const get = (q = "") => GET(new Request(`http://localhost/api/health${q}`));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limited = false;
  mocks.single.mockResolvedValue({ data: { embedding: "[0.1,0.2]" }, error: null });
  mocks.rpc.mockResolvedValue({ data: [{ id: 1 }], error: null });
});

describe("GET /api/health", () => {
  it("answers ok without touching the database", async () => {
    const res = await get();
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.single).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("deep=1 runs one hybrid_search with a stored embedding (no embedding API call)", async () => {
    const res = await get("?deep=1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, search_ms: expect.any(Number) });
    expect(mocks.rpc).toHaveBeenCalledWith("hybrid_search", { query_embedding: "[0.1,0.2]", query_text: "parking", match_count: 1 });
  });

  it("deep=1 answers 503 when the search fails, so the keep-alive run fails", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: "function does not exist" } });
    const res = await get("?deep=1");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "hybrid_search failed: function does not exist" });
  });

  it("deep=1 is rate limited", async () => {
    mocks.limited = true;
    expect((await get("?deep=1")).status).toBe(429);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

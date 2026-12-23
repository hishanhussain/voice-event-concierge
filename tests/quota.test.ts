import { beforeEach, describe, expect, it, vi } from "vitest";

// Supabase and env are mocked: llm_quota, request_log and rate_limits live in `tables`.
const mocks = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  upserts: [] as { table: string; row: Record<string, unknown> }[],
}));

function builder(table: string) {
  let rows = [...(mocks.tables[table] ?? [])];
  const b = {
    select: () => b,
    eq: (col: string, val: unknown) => {
      rows = rows.filter((r) => r[col] === val);
      return b;
    },
    gte: (col: string, val: string) => {
      rows = rows.filter((r) => String(r[col]) >= val);
      return b;
    },
    order: () => b,
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    upsert: async (row: Record<string, unknown>) => {
      mocks.upserts.push({ table, row });
      const list = (mocks.tables[table] ??= []);
      const i = list.findIndex((r) => r.model === row.model);
      if (i >= 0) list[i] = row;
      else list.push(row);
      return { error: null };
    },
    then: (resolve: (v: unknown) => void) => resolve({ data: rows, error: null }),
  };
  return b;
}

vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    from: (table: string) => builder(table),
    rpc: async () => ({ data: true, error: null }), // hit_rate_limit: allowed
  }),
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/lib/env", () => ({
  getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: "test-key", RATE_LIMIT_PER_MIN: 10, GROQ_LLM_MODEL: "openai/gpt-oss-120b" }),
}));

const { recordGroqHeaders, settleQuotaWrites, resetQuotaMemory, lastGroqReading } = await import("@/lib/quota");
const { GET } = await import("@/app/api/quota/route");

beforeEach(() => {
  mocks.tables = {};
  mocks.upserts = [];
  resetQuotaMemory();
});

describe("llm_quota and GET /api/quota", () => {
  it("Groq response headers update llm_quota; /api/quota returns them and nothing else", async () => {
    recordGroqHeaders(
      "openai/gpt-oss-120b",
      new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "86",
        "x-ratelimit-reset-requests": "13m51s",
        "x-ratelimit-limit-tokens": "8000",
        "x-ratelimit-remaining-tokens": "7600",
        "x-ratelimit-reset-tokens": "3s",
        authorization: "Bearer gsk_should_never_leak",
      }),
    );
    await settleQuotaWrites();

    expect(mocks.upserts).toHaveLength(1);
    expect(mocks.upserts[0]?.row).toMatchObject({
      model: "openai/gpt-oss-120b",
      daily_limit: 100,
      remaining: 86,
      reset_seconds: 831,
    });
    expect(lastGroqReading("openai/gpt-oss-120b")?.remaining).toBe(86);

    const res = await GET(new Request("http://localhost/api/quota", { headers: { "x-forwarded-for": "203.0.113.7" } }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["daily_limit", "per_minute", "read_at", "remaining", "reset_seconds"]);
    expect(body).toMatchObject({ daily_limit: 100, remaining: 86, reset_seconds: 831 });
    expect(typeof body.read_at).toBe("string");
    expect(JSON.stringify(body)).not.toMatch(/gsk_|Bearer|model|key/i);
  });

  it("stores nothing when the headers are missing (never estimates)", async () => {
    expect(recordGroqHeaders("openai/gpt-oss-120b", new Headers({ "content-type": "text/event-stream" }))).toBeNull();
    await settleQuotaWrites();
    expect(mocks.upserts).toEqual([]);

    const body = (await (await GET(new Request("http://localhost/api/quota"))).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ daily_limit: null, remaining: null, reset_seconds: null, read_at: null });
  });

  it("per_minute is the limit closest to full: Voyage's 3 searches from request_log", async () => {
    const recent = new Date(Date.now() - 20_000).toISOString();
    mocks.tables.request_log = [
      { embed_source: "voyage", created_at: recent },
      { embed_source: "voyage", created_at: recent },
      { embed_source: "cache", created_at: recent },
    ];
    const body = (await (await GET(new Request("http://localhost/api/quota"))).json()) as { per_minute: unknown };
    expect(body.per_minute).toMatchObject({ service: "voyage", unit: "requests", limit: 3, used: 2 });
  });
});

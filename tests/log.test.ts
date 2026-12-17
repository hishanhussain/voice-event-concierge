import { beforeEach, describe, expect, it, vi } from "vitest";

// The query builder records each call so the test can check the filters.
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), calls: [] as [string, ...unknown[]][], result: { error: null as unknown } }));

vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    rpc: mocks.rpc,
    from: (table: string) => {
      mocks.calls.push(["from", table]);
      const builder = {
        update: (v: unknown) => (mocks.calls.push(["update", v]), builder),
        eq: (...a: unknown[]) => (mocks.calls.push(["eq", ...a]), builder),
        is: (...a: unknown[]) => (mocks.calls.push(["is", ...a]), builder),
        gte: (...a: unknown[]) => (mocks.calls.push(["gte", ...a]), Promise.resolve(mocks.result)),
      };
      return builder;
    },
  }),
}));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: "k", RATE_LIMIT_PER_MIN: 10 }) }));

const { POST } = await import("@/app/api/log/route");

const ID = "0b9e3f0c-6a51-4c1e-9d2a-3f5b7c8d9e10";

/** sendBeacon with a string body sends text/plain. */
function beacon(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/log", {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.calls = [];
  mocks.result = { error: null };
  mocks.rpc.mockResolvedValue({ data: true, error: null });
});

describe("POST /api/log", () => {
  it("sets first_audio_ms on the row with that request_id, only if still empty and recent", async () => {
    const res = await beacon({ request_id: ID, first_audio_ms: 1840 });
    expect(res.status).toBe(204);
    expect(mocks.calls.slice(0, 4)).toEqual([
      ["from", "request_log"],
      ["update", { first_audio_ms: 1840 }],
      ["eq", "request_id", ID],
      ["is", "first_audio_ms", null],
    ]);
    expect(mocks.calls[4]?.[0]).toBe("gte");
  });

  it.each([
    [{ request_id: "12", first_audio_ms: 100 }],
    [{ request_id: ID, first_audio_ms: -5 }],
    [{ request_id: ID, first_audio_ms: 1.5 }],
    [{ request_id: ID, first_audio_ms: 999_999 }],
    [{ request_id: ID }],
    ["{not json"],
  ])("rejects %j", async (body) => {
    const res = await beacon(body);
    expect(res.status).toBe(400);
    expect(mocks.calls).toEqual([]);
  });

  it("rate-limits per IP", async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    expect((await beacon({ request_id: ID, first_audio_ms: 900 })).status).toBe(429);
    expect(mocks.calls).toEqual([]);
  });

  it("still answers 204 when the update fails (a beacon cannot retry)", async () => {
    mocks.result = { error: { message: "boom" } };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await beacon({ request_id: ID, first_audio_ms: 900 })).status).toBe(204);
  });
});

import { describe, expect, it, vi } from "vitest";

// connection() only works inside a real Next.js request; outside one it throws.
vi.mock("next/server", () => ({ connection: async () => {} }));

import { GET } from "@/app/api/health/route";

describe("sample", () => {
  it("runs Vitest", () => {
    expect(1 + 1).toBe(2);
  });
});

describe("GET /api/health", () => {
  it("returns { ok: true }", async () => {
    const res = await GET(new Request("http://localhost/api/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

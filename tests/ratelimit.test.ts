import { beforeEach, describe, expect, it, vi } from "vitest";
import { UI_TEXT } from "@/lib/ui-text";

// A fake hit_rate_limit: a fixed-window counter per key, like the SQL function.
const db = vi.hoisted(() => ({
  counts: new Map<string, number>(),
  calls: [] as { key: string; window_seconds: number; max_hits: number }[],
  fail: false,
}));

vi.mock("@/lib/env", () => ({
  getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: "service-secret", RATE_LIMIT_PER_MIN: 10, DEBUG_LOG: false }),
}));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    rpc: async (name: string, args: { key: string; window_seconds: number; max_hits: number }) => {
      if (name !== "hit_rate_limit") throw new Error(`unexpected rpc ${name}`);
      if (db.fail) return { data: null, error: { message: "database is down" } };
      db.calls.push(args);
      const n = (db.counts.get(args.key) ?? 0) + 1;
      db.counts.set(args.key, n);
      return { data: n <= args.max_hits, error: null };
    },
    from: () => ({ insert: async () => ({ error: null }) }),
  }),
}));

const { checkRateLimit, clientIp, rateLimitKey, RATE_LIMIT_WINDOW_SECONDS } = await import("@/lib/ratelimit");
const { POST: chat } = await import("@/app/api/chat/route");

function request(ip: string, body = "not json"): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
    body,
  });
}

beforeEach(() => {
  db.counts.clear();
  db.calls = [];
  db.fail = false;
});

describe("rate limit key", () => {
  it("is a hash of route and IP that never contains the IP", () => {
    const key = rateLimitKey("chat", "203.0.113.7", "service-secret");
    expect(key).toMatch(/^chat:[0-9a-f]{32}$/);
    expect(key).not.toContain("203.0.113.7");
    expect(rateLimitKey("chat", "203.0.113.7", "service-secret")).toBe(key);
    expect(rateLimitKey("stt", "203.0.113.7", "service-secret")).not.toBe(key);
    expect(rateLimitKey("chat", "203.0.113.7", "other-secret")).not.toBe(key);
  });

  it("takes the first x-forwarded-for address", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "198.51.100.4, 10.0.0.1" }))).toBe("198.51.100.4");
    expect(clientIp(new Headers({ "x-real-ip": "198.51.100.5" }))).toBe("198.51.100.5");
    expect(clientIp(new Headers())).toBe("unknown");
  });
});

describe("checkRateLimit", () => {
  it("allows RATE_LIMIT_PER_MIN requests a minute per IP, then refuses", async () => {
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await checkRateLimit("chat", request("203.0.113.7")));
    expect(results.slice(0, 10).every(Boolean)).toBe(true);
    expect(results[10]).toBe(false);
    expect(db.calls[0]).toMatchObject({ window_seconds: RATE_LIMIT_WINDOW_SECONDS, max_hits: 10 });
    // Another IP has its own count.
    expect(await checkRateLimit("chat", request("203.0.113.8"))).toBe(true);
  });

  it("lets the request through when the counter itself fails", async () => {
    db.fail = true;
    expect(await checkRateLimit("chat", request("203.0.113.7"))).toBe(true);
  });
});

describe("POST /api/chat rate limit", () => {
  it("gives the 11th request in a minute from one IP a 429 before reading the body", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await chat(request("203.0.113.7"))).status).toBe(400); // counted, then rejected as bad JSON
    }
    const res = await chat(request("203.0.113.7"));
    expect(res.status).toBe(429);
    // limit and retry_after_s let the kiosk show the per-minute notice; null when they cannot be read.
    expect(await res.json()).toMatchObject({ error: "too many requests, please wait a moment", code: "rate_limited" });
    expect((await chat(request("203.0.113.9"))).status).toBe(400);
  });

  it("has a friendly wait message for the visitor in both languages", () => {
    expect(UI_TEXT.en.rateLimited).toMatch(/wait a moment/);
    expect(UI_TEXT.ar.rateLimited).toMatch(/الانتظار لحظة/);
  });
});

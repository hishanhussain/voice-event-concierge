import { describe, expect, it, vi } from "vitest";
import { quotaLineText } from "@/components/QuotaLine";
import { embeddingCacheKey, normalizeQuery } from "@/lib/embed/cacheKey";
import { embedQuery, type EmbedCache } from "@/lib/embed/provider";
import { EMBED_DIM } from "@/lib/embed/types";
import { GroqProvider, type GroqChatClient } from "@/lib/llm/groq";
import { dailyLimitAnswer, minuteLimitAnswer } from "@/lib/llm/prompts";
import { FallbackLlmProvider, forceDailyLimitActive } from "@/lib/llm/provider";
import { LlmError, type LlmEvent, type LlmProvider } from "@/lib/llm/types";
import { arabicSeconds, classifyGroqRateLimit, formatWait, parseGroqDuration, readGroqQuotaHeaders } from "@/lib/limits";

async function collect(events: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}
async function* chunks(items: unknown[]) {
  for (const item of items) yield item;
}
const request = { system: "You are a concierge.", messages: [{ role: "user" as const, content: "Where is lunch?" }] };

function groq429(message: string, headers: Record<string, string>): Error {
  return Object.assign(new Error(message), { status: 429, headers: new Headers(headers) });
}
const TPM = (wait: string) =>
  `Rate limit reached for model \`openai/gpt-oss-120b\` on tokens per minute (TPM): Limit 8000, Used 7800, Requested 900. Please try again in ${wait}.`;
const RPD = "Rate limit reached for model `openai/gpt-oss-120b` on requests per day (RPD): Limit 100, Used 100, Requested 1.";

/** GroqProvider over a fake client; each call plays the next script entry (the last repeats). */
function groqWith(script: (Error | unknown[])[], options: { onHeaders?: (h: { get(n: string): string | null }) => void } = {}) {
  const create = vi.fn(async () => {
    const next = script[Math.min(create.mock.calls.length - 1, script.length - 1)];
    if (next instanceof Error) throw next;
    return chunks(next ?? []);
  });
  const sleep = vi.fn(async () => {});
  const provider = new GroqProvider({
    apiKey: "gsk_test",
    model: "openai/gpt-oss-120b",
    client: { chat: { completions: { create } } } as unknown as GroqChatClient,
    sleep,
    onHeaders: options.onHeaders,
  });
  return { provider, create, sleep };
}
const hello = [{ choices: [{ delta: { content: "Hall B [1]." } }] }];

describe("Groq: one wait-and-retry on a short per-minute 429", () => {
  it("retry-after 1.7: waits 1.7 s + 250 ms, retries once, then streams (one retry event)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const g = groqWith([groq429(TPM("1.7s"), { "retry-after": "1.7" }), hello]);

    const events = await collect(g.provider.stream(request));

    expect(g.create).toHaveBeenCalledTimes(2);
    expect(g.sleep).toHaveBeenCalledTimes(1);
    expect(g.sleep).toHaveBeenCalledWith(1950, undefined);
    expect(events.filter((e) => e.type === "retry")).toHaveLength(1);
    expect(events.find((e) => e.type === "text")).toEqual({ type: "text", text: "Hall B [1]." });
    vi.restoreAllMocks();
  });

  it("reads x-ratelimit-reset-tokens when there is no retry-after", () => {
    expect(classifyGroqRateLimit(TPM("2s"), new Headers({ "x-ratelimit-reset-tokens": "4.2s" }))).toEqual({
      scope: "minute",
      unit: "tokens",
      limit: 8000,
      waitSeconds: 4.2,
    });
  });

  it("retry-after 30: no retry, thrown as a per-minute rate_limit (the route answers minute_limit)", async () => {
    const g = groqWith([groq429(TPM("29.5s"), { "retry-after": "30" }), hello]);

    const err = await collect(g.provider.stream(request)).catch((e: unknown) => e);

    expect(g.create).toHaveBeenCalledTimes(1);
    expect(g.sleep).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(LlmError);
    expect(err).toMatchObject({ kind: "rate_limit", rateLimit: { scope: "minute", waitSeconds: 30 } });
  });

  it("the daily limit: no wait, no retry; FallbackLlmProvider moves to the M5 fallback", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const g = groqWith([groq429(RPD, { "retry-after": "2", "x-ratelimit-reset-requests": "14m24s" })]);
    const fallback: LlmProvider = {
      name: "anthropic",
      model: "claude-haiku-5-5",
      async *stream() {
        yield { type: "text", text: "Lunch is in the Food Court [1]." };
        yield { type: "final", inputTokens: 600, outputTokens: 9 };
      },
    };

    const events = await collect(new FallbackLlmProvider(g.provider, fallback).stream(request));

    expect(g.create).toHaveBeenCalledTimes(1);
    expect(g.sleep).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ type: "fallback", reason: "rate_limit", message: expect.stringMatching(/^groq_daily_limit: /) as unknown });
    expect(events[1]).toEqual({ type: "text", text: "Lunch is in the Food Court [1]." });
    vi.restoreAllMocks();
  });

  it("the daily limit with no fallback is thrown with the refill time from x-ratelimit-reset-requests", async () => {
    const g = groqWith([groq429(RPD, { "retry-after": "2", "x-ratelimit-reset-requests": "3h10m" })]);
    const err = await collect(new FallbackLlmProvider(g.provider, null).stream(request)).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "rate_limit", rateLimit: { scope: "daily", waitSeconds: 11400 } });
    expect((err as Error).message).toMatch(/^groq_daily_limit: /);
  });

  it("never retries after text has started streaming", async () => {
    const create = vi.fn(async () =>
      (async function* () {
        yield { choices: [{ delta: { content: "Lunch is " } }] };
        throw groq429(TPM("1s"), { "retry-after": "1" });
      })(),
    );
    const sleep = vi.fn(async () => {});
    const provider = new GroqProvider({
      apiKey: "k",
      model: "m",
      client: { chat: { completions: { create } } } as unknown as GroqChatClient,
      sleep,
    });
    const seen: LlmEvent[] = [];
    const err = await (async () => {
      for await (const e of provider.stream(request)) seen.push(e);
    })().catch((e: unknown) => e);

    expect(seen).toEqual([{ type: "text", text: "Lunch is " }]);
    expect(err).toMatchObject({ kind: "rate_limit" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries at most once per LLM call: a second short 429 is thrown", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const g = groqWith([groq429(TPM("1s"), { "retry-after": "1" })]);
    await expect(collect(g.provider.stream(request))).rejects.toMatchObject({ kind: "rate_limit" });
    expect(g.create).toHaveBeenCalledTimes(2);
    expect(g.sleep).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("passes the 429's headers to onHeaders (they carry the daily count)", async () => {
    const seen: (string | null)[] = [];
    const g = groqWith([groq429(RPD, { "x-ratelimit-remaining-requests": "0", "x-ratelimit-limit-requests": "100" })], {
      onHeaders: (h) => seen.push(h.get("x-ratelimit-remaining-requests")),
    });
    await collect(g.provider.stream(request)).catch(() => {});
    expect(seen).toEqual(["0"]);
  });

  it("reports cached prompt tokens from usage.prompt_tokens_details", async () => {
    const g = groqWith([
      [
        { choices: [{ delta: { content: "Hi" } }] },
        { choices: [{ delta: {} }], x_groq: { usage: { prompt_tokens: 2000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 1536 } } } },
      ],
    ]);
    const events = await collect(g.provider.stream(request));
    expect(events.at(-1)).toEqual({ type: "final", inputTokens: 2000, outputTokens: 5, cachedInputTokens: 1536 });
  });

  it("GROQ_FORCE_DAILY_LIMIT works only under npm run dev, never in production or tests", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(forceDailyLimitActive({ GROQ_FORCE_DAILY_LIMIT: true })).toBe(false);
    vi.stubEnv("NODE_ENV", "test");
    expect(forceDailyLimitActive({ GROQ_FORCE_DAILY_LIMIT: true })).toBe(false);
    vi.stubEnv("NODE_ENV", "development");
    expect(forceDailyLimitActive({ GROQ_FORCE_DAILY_LIMIT: true })).toBe(true);
    expect(forceDailyLimitActive({ GROQ_FORCE_DAILY_LIMIT: false })).toBe(false);
    vi.unstubAllEnvs();
  });

  it("a forced daily limit never calls Groq", async () => {
    const create = vi.fn();
    const provider = new GroqProvider({
      apiKey: "k",
      model: "m",
      client: { chat: { completions: { create } } } as unknown as GroqChatClient,
      forceDailyLimit: { resetSeconds: () => 840 },
    });
    await expect(collect(provider.stream(request))).rejects.toMatchObject({
      kind: "rate_limit",
      rateLimit: { scope: "daily", waitSeconds: 840 },
    });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("limit parsing and wording", () => {
  it.each([
    ["1.7s", 1.7],
    ["2m59.56s", 179.56],
    ["7h12m", 25920],
    ["500ms", 0.5],
    ["30", 30],
    ["soon", null],
  ] as const)("parseGroqDuration(%s) = %s", (raw, seconds) => {
    expect(parseGroqDuration(raw)).toBe(seconds);
  });

  it("reads the daily request count and the per-minute tokens from Groq's headers, and nothing without them", () => {
    const at = new Date("2026-12-23T10:00:00Z");
    expect(
      readGroqQuotaHeaders(
        new Headers({
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "87",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-limit-tokens": "8000",
          "x-ratelimit-remaining-tokens": "5400",
          "x-ratelimit-reset-tokens": "19.5s",
        }),
        at,
      ),
    ).toEqual({
      dailyLimit: 100,
      remaining: 87,
      resetSeconds: 180,
      minuteTokenLimit: 8000,
      minuteTokensRemaining: 5400,
      minuteResetSeconds: 20,
      readAt: at.toISOString(),
    });
    expect(readGroqQuotaHeaders(new Headers({ "x-ratelimit-limit-tokens": "8000" }))).toBeNull();
  });

  it.each([
    [900, "en", "about 15 minutes"],
    [11400, "en", "about 3 hours"],
    [40, "en", "about 1 minute"],
    [3600, "en", "about 1 hour"],
    [900, "ar", "حوالي 15 دقيقة"],
    [11400, "ar", "حوالي 3 ساعات"],
    [120, "ar", "حوالي دقيقتين"],
  ] as const)("formatWait(%i, %s) = %s", (s, lang, text) => {
    expect(formatWait(s, lang)).toBe(text);
  });

  it("the daily and per-minute answers say it is a free-plan limit, in both languages", () => {
    expect(dailyLimitAnswer("en", 900)).toMatch(/paused, not broken.*more answers in about 15 minutes/);
    expect(dailyLimitAnswer("ar", 11400)).toContain("حوالي 3 ساعات");
    expect(minuteLimitAnswer("en", { unit: "requests", limit: 10, reset_seconds: 41.2 })).toBe(
      "This free demo allows 10 questions a minute, and that's been reached. You can ask again in 42 seconds.",
    );
    expect(minuteLimitAnswer("ar", { unit: "requests", limit: 3, reset_seconds: 20 })).toContain("20 ثانية");
    expect(minuteLimitAnswer("ar", { unit: "tokens", limit: 8000, reset_seconds: 8 })).toContain("بعد 8 ثوانٍ.");
  });

  it.each([
    [1, "ثانية واحدة"],
    [2, "ثانيتين"],
    [3, "3 ثوانٍ"],
    [10, "10 ثوانٍ"],
    [11, "11 ثانية"],
    [45, "45 ثانية"],
  ])("arabicSeconds(%i) is %s", (n, expected) => {
    expect(arabicSeconds(n)).toBe(expected);
  });
});

describe("query embedding cache", () => {
  const vector = Array.from({ length: EMBED_DIM }, (_, i) => i / EMBED_DIM);
  const env = {
    EMBEDDINGS_PROVIDER: "voyage" as const,
    VOYAGE_API_KEY: "al-test",
    VOYAGE_MODEL: "voyage-4",
    VOYAGE_BASE_URL: "https://ai.mongodb.com/v1",
    CLOUDFLARE_ACCOUNT_ID: undefined,
    CLOUDFLARE_API_TOKEN: undefined,
  };
  function memoryCache(): EmbedCache & { store: Map<string, number[]> } {
    const store = new Map<string, number[]>();
    return {
      store,
      get: async (key) => store.get(key) ?? null,
      put: async (key, embedding) => {
        store.set(key, embedding);
      },
    };
  }

  it("normalises case, spaces and trailing ? ؟ ، before hashing", () => {
    expect(normalizeQuery("  Where is LUNCH   on day 1?? ")).toBe("where is lunch on day 1");
    expect(normalizeQuery("أين غرفة الصلاة؟")).toBe("أين غرفة الصلاة");
    expect(normalizeQuery("أين غرفة الصلاة ،")).toBe("أين غرفة الصلاة");
    expect(embeddingCacheKey("voyage", "voyage-4", "Where is lunch?")).toBe(embeddingCacheKey("voyage", "voyage-4", "where is lunch"));
    // The model is in the key: vectors from different models never mix.
    expect(embeddingCacheKey("voyage", "voyage-4", "x")).not.toBe(embeddingCacheKey("cloudflare", "@cf/baai/bge-m3", "x"));
    expect(embeddingCacheKey("voyage", "voyage-4", "x")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the same question twice (other case, trailing ?) calls Voyage once; the second is source cache", async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: [{ embedding: vector }] }));
    vi.stubGlobal("fetch", fetchMock);
    const cache = memoryCache();

    const first = await embedQuery("Where is lunch on day 1?", { env, cache });
    const second = await embedQuery("where is LUNCH on day 1", { env, cache });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.source).toBe("voyage");
    expect(second.source).toBe("cache");
    expect(second.embedding).toEqual(vector);
    // Only the hash is stored, never the question.
    expect([...cache.store.keys()][0]).toMatch(/^[0-9a-f]{64}$/);
    vi.unstubAllGlobals();
  });
});

describe("quota line", () => {
  const now = Date.parse("2026-12-23T10:00:00Z");
  const reading = {
    daily_limit: 100,
    remaining: 87,
    reset_seconds: 840,
    read_at: "2026-12-23T09:59:00Z",
    per_minute: { service: "voyage" as const, unit: "requests" as const, limit: 3, used: 1, reset_seconds: 40 },
  };

  it("shows answers left today, and the per-minute count only near its limit", () => {
    expect(quotaLineText(reading, "en", now)).toBe("Free demo: 87 of 100 answers left today");
    expect(quotaLineText({ ...reading, per_minute: { ...reading.per_minute, used: 2 } }, "en", now)).toBe(
      "Free demo: 87 of 100 answers left today · 2 of 3 questions this minute",
    );
  });

  it("at 0 says when more answers come, and hides with no reading or one older than 24 hours", () => {
    expect(quotaLineText({ ...reading, remaining: 0 }, "en", now)).toBe("Daily free limit reached, more answers in about 13 minutes");
    expect(quotaLineText(null, "en", now)).toBeNull();
    expect(quotaLineText({ ...reading, read_at: "2026-12-22T09:00:00Z" }, "en", now)).toBeNull();
    expect(quotaLineText({ ...reading, daily_limit: null, remaining: null, read_at: null }, "en", now)).toBeNull();
  });
});

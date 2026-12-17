import { describe, expect, it, vi } from "vitest";
import { embedQuery } from "@/lib/embed/provider";
import { describeNetworkError, isDnsError, retryOnNetworkError } from "@/lib/net";
import { searchPassages, searchQuery } from "@/lib/search";

const vector = Array.from({ length: 1024 }, () => 0.01);
const voyageEnv = {
  EMBEDDINGS_PROVIDER: "voyage" as const,
  VOYAGE_API_KEY: "al-test",
  VOYAGE_MODEL: "voyage-4",
  VOYAGE_BASE_URL: undefined,
  CLOUDFLARE_ACCOUNT_ID: undefined,
  CLOUDFLARE_API_TOKEN: undefined,
};

function fetchFailed(code = "ECONNRESET") {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code }) });
}

describe("retryOnNetworkError", () => {
  it("retries a network failure once", async () => {
    const attempt = vi.fn().mockRejectedValueOnce(fetchFailed()).mockResolvedValueOnce("ok");
    await expect(retryOnNetworkError(attempt, { delayMs: 0 })).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("gives up after the second failure", async () => {
    const attempt = vi.fn().mockRejectedValue(fetchFailed());
    await expect(retryOnNetworkError(attempt, { delayMs: 0 })).rejects.toThrow("fetch failed");
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors or aborted requests", async () => {
    const other = vi.fn().mockRejectedValue(new Error("bad"));
    await expect(retryOnNetworkError(other, { delayMs: 0 })).rejects.toThrow("bad");
    expect(other).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();
    const aborted = vi.fn().mockRejectedValue(fetchFailed());
    await expect(retryOnNetworkError(aborted, { delayMs: 0, signal: controller.signal })).rejects.toThrow();
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it("retries a DNS failure twice, with the longer delays", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(fetchFailed("ENOTFOUND"))
      .mockRejectedValueOnce(fetchFailed("ENOTFOUND"))
      .mockResolvedValueOnce("ok");
    await expect(retryOnNetworkError(attempt, { delayMs: 0, dnsDelaysMs: [0, 0] })).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(3);

    const down = vi.fn().mockRejectedValue(fetchFailed("EAI_AGAIN"));
    await expect(retryOnNetworkError(down, { dnsDelaysMs: [0, 0] })).rejects.toThrow("fetch failed");
    expect(down).toHaveBeenCalledTimes(3);
  });

  it("waits 1 s then 2 s by default for DNS", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const attempt = vi.fn().mockRejectedValue(fetchFailed("ENOTFOUND"));
      const result = retryOnNetworkError(attempt).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(999);
      expect(attempt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempt).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(attempt).toHaveBeenCalledTimes(3);
      expect(await result).toBeInstanceOf(TypeError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds a DNS code anywhere in the cause chain", () => {
    expect(isDnsError(fetchFailed("ENOTFOUND"))).toBe(true);
    expect(isDnsError(new Error("Connection error.", { cause: fetchFailed("EAI_AGAIN") }))).toBe(true);
    expect(isDnsError(fetchFailed("ECONNRESET"))).toBe(false);
    expect(isDnsError("ENOTFOUND")).toBe(false);
  });

  it("describes the cause", () => {
    expect(describeNetworkError(fetchFailed())).toBe("fetch failed (ECONNRESET: other side closed)");
    expect(describeNetworkError(new TypeError("fetch failed"))).toBe("fetch failed");
  });
});

describe("embedQuery network retry", () => {
  it("recovers from one dropped connection", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(fetchFailed())
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: vector }] }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await embedQuery("q", { env: voyageEnv });
    expect(result.embedding).toHaveLength(1024);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports the cause when every try fails", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetchMock = vi.fn().mockRejectedValue(fetchFailed("ENOTFOUND"));
      vi.stubGlobal("fetch", fetchMock);
      const result = embedQuery("q", { env: voyageEnv }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await result).toMatchObject({ kind: "other", message: "voyage: fetch failed (ENOTFOUND: other side closed)" });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a 429", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"detail":"rate limit"}', { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(embedQuery("q", { env: voyageEnv })).rejects.toMatchObject({ kind: "rate_limit" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("searchPassages network retry", () => {
  const row = { id: 1, source_file: "faqs.md", source_ref: "FAQ 1", content: "x", score: 0.03, similarity: 0.5 };
  const netError = { data: null, error: { message: "TypeError: fetch failed", details: "Error: ECONNRESET\n at ...", code: "" } };

  it("retries hybrid_search once when supabase-js reports fetch failed", async () => {
    const rpc = vi.fn().mockResolvedValueOnce(netError).mockResolvedValueOnce({ data: [row], error: null });
    const passages = await searchPassages([0.1], "q", { client: { rpc } as never });
    expect(passages).toHaveLength(1);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("does not retry a SQL error, and keeps the details when giving up", async () => {
    const sqlError = vi.fn().mockResolvedValue({ data: null, error: { message: "function does not exist", code: "42883" } });
    await expect(searchPassages([0.1], "q", { client: { rpc: sqlError } as never })).rejects.toThrow(/does not exist/);
    expect(sqlError).toHaveBeenCalledTimes(1);

    const down = vi.fn().mockResolvedValue(netError);
    await expect(searchPassages([0.1], "q", { client: { rpc: down } as never })).rejects.toThrow(
      "hybrid_search failed: TypeError: fetch failed (Error: ECONNRESET)",
    );
    expect(down).toHaveBeenCalledTimes(2);
  });
});

describe("searchQuery", () => {
  it("is the question alone without history", () => {
    expect(searchQuery("Where is lunch?", [])).toBe("Where is lunch?");
  });

  it("adds the visitor's last question, not the assistant's answer", () => {
    const history = [
      { role: "user" as const, content: "Book the workshop" },
      { role: "assistant" as const, content: "Which one?" },
    ];
    expect(searchQuery("The first one", history)).toBe("Book the workshop\nThe first one");
  });

  it("caps the previous question at 500 characters", () => {
    const long = "a".repeat(900);
    expect(searchQuery("q", [{ role: "user", content: long }])).toBe(`${"a".repeat(500)}\nq`);
  });
});

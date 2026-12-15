import { describe, expect, it, vi } from "vitest";
import { embedQuery } from "@/lib/embed/provider";
import { describeNetworkError, retryOnNetworkError } from "@/lib/net";
import { searchPassages } from "@/lib/search";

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

  it("reports the cause when both tries fail", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(fetchFailed("ENOTFOUND")));
    await expect(embedQuery("q", { env: voyageEnv })).rejects.toMatchObject({
      kind: "other",
      message: "voyage: fetch failed (ENOTFOUND: other side closed)",
    });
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

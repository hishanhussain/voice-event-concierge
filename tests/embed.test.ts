import { describe, expect, it, vi } from "vitest";
import { embedQuery } from "@/lib/embed/provider";
import { EMBED_DIM, EmbedError } from "@/lib/embed/types";
import { ATLAS_VOYAGE_URL, VOYAGE_URL, voyageBaseUrl } from "@/lib/embed/voyage";

const vector = Array.from({ length: EMBED_DIM }, (_, i) => i / EMBED_DIM);

const voyageEnv = {
  EMBEDDINGS_PROVIDER: "voyage" as const,
  VOYAGE_API_KEY: "al-test",
  VOYAGE_MODEL: "voyage-4",
  VOYAGE_BASE_URL: "https://ai.mongodb.com/v1",
  CLOUDFLARE_ACCOUNT_ID: undefined,
  CLOUDFLARE_API_TOKEN: undefined,
};

function stubFetch(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("voyageBaseUrl", () => {
  it("uses VOYAGE_BASE_URL when set", () => {
    expect(voyageBaseUrl("pa-x", "https://ai.mongodb.com/v1/")).toBe("https://ai.mongodb.com/v1");
  });
  it("adds /v1 to a bare host", () => {
    expect(voyageBaseUrl("al-x", "https://ai.mongodb.com")).toBe("https://ai.mongodb.com/v1");
    expect(voyageBaseUrl("al-x", "https://ai.mongodb.com/")).toBe("https://ai.mongodb.com/v1");
  });
  it("otherwise picks the host from the key, like the ingest", () => {
    expect(voyageBaseUrl("al-x")).toBe(ATLAS_VOYAGE_URL);
    expect(voyageBaseUrl("pa-x")).toBe(VOYAGE_URL);
  });
});

describe("embedQuery", () => {
  it("embeds with Voyage, input_type query, through VOYAGE_BASE_URL", async () => {
    const fetchMock = stubFetch(Response.json({ data: [{ index: 0, embedding: vector }] }));

    const result = await embedQuery("Where is lunch on day 1?", { env: voyageEnv });

    expect(result.embedding).toHaveLength(EMBED_DIM);
    expect(result).toMatchObject({ provider: "voyage", model: "voyage-4" });
    expect(result.ms).toBeGreaterThanOrEqual(0);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://ai.mongodb.com/v1/embeddings");
    expect(JSON.parse(init.body as string)).toEqual({
      input: ["Where is lunch on day 1?"],
      model: "voyage-4",
      input_type: "query",
      output_dimension: 1024,
    });
  });

  it("embeds with Cloudflare bge-m3 when EMBEDDINGS_PROVIDER=cloudflare", async () => {
    const fetchMock = stubFetch(Response.json({ success: true, result: { data: [vector] } }));

    const result = await embedQuery("أين غرفة الصلاة؟", {
      env: {
        ...voyageEnv,
        EMBEDDINGS_PROVIDER: "cloudflare",
        CLOUDFLARE_ACCOUNT_ID: "acc",
        CLOUDFLARE_API_TOKEN: "tok",
      },
    });

    expect(result).toMatchObject({ provider: "cloudflare", model: "@cf/baai/bge-m3" });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/baai/bge-m3");
  });

  it("reports Voyage's card-less 429 as a rate limit, without retrying", async () => {
    const fetchMock = stubFetch(
      new Response(
        "You have not yet added your payment method in the billing page and will have reduced rate limits of 3 RPM",
        { status: 429 },
      ),
    );
    // That body has no "rate limit" words, but also no quota words: still a rate limit.
    const err = await embedQuery("q", { env: voyageEnv }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err).toMatchObject({ kind: "rate_limit", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a 402 as billing", async () => {
    stubFetch(new Response("payment required", { status: 402 }));
    await expect(embedQuery("q", { env: voyageEnv })).rejects.toMatchObject({ kind: "billing" });
  });

  it("rejects a vector of the wrong size", async () => {
    stubFetch(Response.json({ data: [{ embedding: [0.1, 0.2] }] }));
    await expect(embedQuery("q", { env: voyageEnv })).rejects.toThrow(/expected 1024/);
  });
});

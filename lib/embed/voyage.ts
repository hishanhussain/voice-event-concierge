import "server-only";
import { checkVector, EMBED_DIM, EmbedError, throwForStatus } from "@/lib/embed/types";
import { describeNetworkError, fetchWithNetworkRetry, isNetworkError } from "@/lib/net";

export const VOYAGE_URL = "https://api.voyageai.com/v1";
// Keys made in MongoDB Atlas ("al-...") only work on the Atlas host.
export const ATLAS_VOYAGE_URL = "https://ai.mongodb.com/v1";

/**
 * VOYAGE_BASE_URL when set, else picked from the key exactly as ingest/embedders.py
 * does. A bare host ("https://ai.mongodb.com") gets the "/v1" API path added.
 */
export function voyageBaseUrl(apiKey: string, baseUrl?: string): string {
  if (baseUrl) {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path === "" ? "/v1" : path}`;
  }
  return apiKey.startsWith("al-") ? ATLAS_VOYAGE_URL : VOYAGE_URL;
}

/**
 * One query embedding, input_type "query" (ingest used "document"). Only a
 * network-level failure is retried (once); HTTP errors such as 429 are not.
 */
export async function voyageEmbedQuery(
  text: string,
  options: { apiKey: string; model: string; baseUrl?: string; signal?: AbortSignal },
): Promise<number[]> {
  const url = `${voyageBaseUrl(options.apiKey, options.baseUrl)}/embeddings`;
  let res: Response;
  try {
    res = await fetchWithNetworkRetry(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        input: [text],
        model: options.model,
        input_type: "query",
        output_dimension: EMBED_DIM,
      }),
      signal: options.signal,
    });
  } catch (err) {
    if (isNetworkError(err)) throw new EmbedError("voyage", "other", `voyage: ${describeNetworkError(err)}`);
    throw err;
  }
  await throwForStatus("voyage", res);
  const body = (await res.json()) as { data?: { embedding?: unknown }[] };
  return checkVector("voyage", body.data?.[0]?.embedding);
}

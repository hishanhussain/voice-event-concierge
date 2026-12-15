import "server-only";
import { checkVector, EMBED_DIM, throwForStatus } from "@/lib/embed/types";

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

/** One query embedding, input_type "query" (ingest used "document"). Not retried. */
export async function voyageEmbedQuery(
  text: string,
  options: { apiKey: string; model: string; baseUrl?: string; signal?: AbortSignal },
): Promise<number[]> {
  const res = await fetch(`${voyageBaseUrl(options.apiKey, options.baseUrl)}/embeddings`, {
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
  await throwForStatus("voyage", res);
  const body = (await res.json()) as { data?: { embedding?: unknown }[] };
  return checkVector("voyage", body.data?.[0]?.embedding);
}

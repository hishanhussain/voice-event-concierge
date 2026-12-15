import "server-only";
import { getEnv, type Env } from "@/lib/env";
import { cloudflareEmbedQuery, CLOUDFLARE_MODEL } from "@/lib/embed/cloudflare";
import { EmbedError, type EmbedProviderName } from "@/lib/embed/types";
import { voyageEmbedQuery } from "@/lib/embed/voyage";

export type QueryEmbedding = {
  embedding: number[];
  provider: EmbedProviderName;
  model: string;
  ms: number;
};

type EmbedEnv = Pick<
  Env,
  | "EMBEDDINGS_PROVIDER"
  | "VOYAGE_API_KEY"
  | "VOYAGE_MODEL"
  | "VOYAGE_BASE_URL"
  | "CLOUDFLARE_ACCOUNT_ID"
  | "CLOUDFLARE_API_TOKEN"
>;

/**
 * Embeds a visitor's question with the same provider and model as the ingest
 * (EMBEDDINGS_PROVIDER). Vectors from different models must never be mixed, so
 * there is no silent switch here: a failure is thrown as EmbedError.
 */
export async function embedQuery(
  text: string,
  options: { signal?: AbortSignal; env?: EmbedEnv } = {},
): Promise<QueryEmbedding> {
  const env = options.env ?? getEnv();
  const started = performance.now();
  let embedding: number[];
  let model: string;

  if (env.EMBEDDINGS_PROVIDER === "cloudflare") {
    if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
      throw new EmbedError("cloudflare", "other", "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set");
    }
    model = CLOUDFLARE_MODEL;
    embedding = await cloudflareEmbedQuery(text, {
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      apiToken: env.CLOUDFLARE_API_TOKEN,
      signal: options.signal,
    });
  } else {
    if (!env.VOYAGE_API_KEY) {
      throw new EmbedError("voyage", "other", "VOYAGE_API_KEY must be set");
    }
    model = env.VOYAGE_MODEL;
    embedding = await voyageEmbedQuery(text, {
      apiKey: env.VOYAGE_API_KEY,
      model,
      baseUrl: env.VOYAGE_BASE_URL,
      signal: options.signal,
    });
  }

  return {
    embedding,
    provider: env.EMBEDDINGS_PROVIDER,
    model,
    ms: Math.round(performance.now() - started),
  };
}

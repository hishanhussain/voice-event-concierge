import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getEnv, type Env } from "@/lib/env";
import { embeddingCacheKey } from "@/lib/embed/cacheKey";
import { cloudflareEmbedQuery, CLOUDFLARE_MODEL } from "@/lib/embed/cloudflare";
import { EMBED_DIM, EmbedError, type EmbedProviderName } from "@/lib/embed/types";
import { voyageEmbedQuery } from "@/lib/embed/voyage";
import { getSupabase } from "@/lib/supabase";

export type QueryEmbedding = {
  embedding: number[];
  provider: EmbedProviderName;
  model: string;
  ms: number;
  /** "cache" when query_embedding_cache had it (no provider call), else the provider that embedded it. */
  source: EmbedProviderName | "cache";
};

/** Where cached query vectors live (query_embedding_cache, migration 0007). */
export type EmbedCache = {
  get(key: string): Promise<number[] | null>;
  put(key: string, embedding: number[]): Promise<void>;
};

/** pgvector comes back from PostgREST as the text "[0.1,0.2,...]". */
function parseVector(value: unknown): number[] | null {
  const arr = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  return Array.isArray(arr) && arr.length === EMBED_DIM && arr.every((x) => typeof x === "number") ? arr : null;
}

/**
 * The cache in Supabase. Every failure is logged and treated as a miss: the
 * cache saves Voyage calls, it must never stop an answer.
 */
export function supabaseEmbedCache(client: SupabaseClient): EmbedCache {
  return {
    async get(key) {
      try {
        const { data, error } = await client
          .from("query_embedding_cache")
          .select("embedding, hits")
          .eq("key", key)
          .maybeSingle();
        if (error) {
          console.error("query_embedding_cache read failed:", error.message);
          return null;
        }
        const row = data as { embedding: unknown; hits: number | null } | null;
        const embedding = row ? parseVector(row.embedding) : null;
        if (!row || !embedding) return null;
        const touched = await client
          .from("query_embedding_cache")
          .update({ last_used_at: new Date().toISOString(), hits: (row.hits ?? 0) + 1 })
          .eq("key", key);
        if (touched.error) console.error("query_embedding_cache update failed:", touched.error.message);
        return embedding;
      } catch (err) {
        console.error("query_embedding_cache read failed:", err);
        return null;
      }
    },
    async put(key, embedding) {
      try {
        const { error } = await client
          .from("query_embedding_cache")
          .upsert({ key, embedding: JSON.stringify(embedding) }, { onConflict: "key", ignoreDuplicates: true });
        if (error) console.error("query_embedding_cache write failed:", error.message);
      } catch (err) {
        console.error("query_embedding_cache write failed:", err);
      }
    },
  };
}

function defaultCache(): EmbedCache | null {
  try {
    return supabaseEmbedCache(getSupabase());
  } catch {
    return null; // no database configured (e.g. a unit test): no cache
  }
}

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
 *
 * First it looks in query_embedding_cache under a hash of provider, model and
 * the normalised question (lib/embed/cacheKey.ts). A hit costs no provider
 * call, which matters with Voyage's 3 requests a minute; a miss is embedded
 * and stored. `cache: null` turns the cache off.
 */
export async function embedQuery(
  text: string,
  options: { signal?: AbortSignal; env?: EmbedEnv; cache?: EmbedCache | null } = {},
): Promise<QueryEmbedding> {
  const env = options.env ?? getEnv();
  const started = performance.now();
  const provider = env.EMBEDDINGS_PROVIDER;
  const model = provider === "cloudflare" ? CLOUDFLARE_MODEL : env.VOYAGE_MODEL;
  const cache = options.cache === undefined ? defaultCache() : options.cache;
  const key = embeddingCacheKey(provider, model, text);

  const cached = cache ? await cache.get(key) : null;
  if (cached) {
    return { embedding: cached, provider, model, ms: Math.round(performance.now() - started), source: "cache" };
  }

  const embedding = await embedWithProvider(text, env, options.signal);
  if (cache) await cache.put(key, embedding);
  return { embedding, provider, model, ms: Math.round(performance.now() - started), source: provider };
}

/** One provider call, no cache. */
async function embedWithProvider(text: string, env: EmbedEnv, signal?: AbortSignal): Promise<number[]> {
  if (env.EMBEDDINGS_PROVIDER === "cloudflare") {
    if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
      throw new EmbedError("cloudflare", "other", "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set");
    }
    return cloudflareEmbedQuery(text, {
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      apiToken: env.CLOUDFLARE_API_TOKEN,
      signal,
    });
  }
  if (!env.VOYAGE_API_KEY) {
    throw new EmbedError("voyage", "other", "VOYAGE_API_KEY must be set");
  }
  return voyageEmbedQuery(text, {
    apiKey: env.VOYAGE_API_KEY,
    model: env.VOYAGE_MODEL,
    baseUrl: env.VOYAGE_BASE_URL,
    signal,
  });
}

import { createHash } from "node:crypto";

/**
 * Keys for query_embedding_cache (migration 0007). No server-only import, so
 * scripts/warm-cache.ts can use it too.
 *
 * Two questions that differ only in case, spacing or a trailing "?" (or the
 * Arabic "؟" and "،") share one entry, so a repeated question costs no Voyage
 * call. The provider and model are part of the key, so vectors from different
 * models are never mixed (CLAUDE.md). The table stores only this hash, never
 * the question text.
 */

/** Trailing punctuation that does not change what is asked. */
const TRAILING_PUNCTUATION = /[\s?!.,;:؟،؛…。"'“”‘’]+$/u;

export function normalizeQuery(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(TRAILING_PUNCTUATION, "")
    .trim();
}

export function embeddingCacheKey(provider: string, model: string, text: string): string {
  return createHash("sha256").update(`${provider}:${model}:${normalizeQuery(text)}`).digest("hex");
}

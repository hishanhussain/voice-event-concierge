import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { retryOnNetworkError } from "@/lib/net";
import { getSupabase } from "@/lib/supabase";

/** How many passages go to the LLM (CLAUDE.md). */
export const PASSAGE_COUNT = 6;
/**
 * Search passages the model still gets in tool rounds after the first: the
 * tool results carry the rest, and every round re-sends the whole prompt
 * against Groq's free 8,000 tokens a minute.
 */
export const TOOL_ROUND_PASSAGES = 3;

/**
 * The low-score guard: when no passage reaches this cosine similarity, the
 * question is about something the data does not cover, so the chat route skips
 * the LLM and gives the fixed Help Desk answer.
 *
 * Why similarity and not the fused score: RRF depends only on rank, so the top
 * fused score is always between 1/61 and 2/61, for good and bad questions alike.
 *
 * Tuned on 15 Dec 2026 with voyage-4 on 34 questions (12 + 10 answerable,
 * 7 + 5 off-topic, EN + AR). Answerable questions scored 0.336 (a speaker's name)
 * to 0.654. Off-topic questions far from the data (poem, football, weather,
 * capital of France) scored 0.111 to 0.287. Off-topic questions that share
 * words with the data (hotel, ATM, dog) scored 0.381 to 0.426, inside the
 * answerable range, so they are left to the prompt's "I don't know" rule.
 * The guard is set below every answerable score: a wrong "I don't know" costs
 * more than one LLM call. Retune from request_log.top_similarity, and after any
 * change of embedding model (bge-m3 scores run higher, so 0.30 rarely fires
 * there, which is the safe direction).
 */
export const MIN_TOP_SIMILARITY = 0.3;

/**
 * "hybrid" is the kiosk's search. "vector" is for the eval only (lib/evalMode.ts):
 * hybrid_search with no query text, so the full-text side finds nothing and the
 * passages come back in plain vector order (RRF of the vector ranks alone).
 */
export type SearchMode = "hybrid" | "vector";

/** A search hit numbered 1..n; `n` is the number the model cites as [n]. */
export type Passage = {
  n: number;
  id: number;
  sourceFile: string;
  sourceRef: string;
  content: string;
  /** Reciprocal rank fusion score (k = 60). Orders the passages. */
  score: number;
  /**
   * Cosine similarity between the question and this passage. Feeds the guard.
   * null in keyword-only mode (keywordSearch): there was no question vector.
   */
  similarity: number | null;
};

const rowSchema = z.object({
  id: z.coerce.number(),
  source_file: z.string(),
  source_ref: z.string(),
  content: z.string(),
  score: z.coerce.number(),
  similarity: z.coerce.number().nullable(),
});

export class SearchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SearchError";
  }
}

type PostgrestErrorLike = { message: string; details?: string; code?: string };

/** supabase-js turns a thrown fetch into an error with an empty code and this message. */
function isFetchFailure(error: PostgrestErrorLike): boolean {
  return /^(TypeError|FetchError): fetch failed/.test(error.message);
}

class SearchNetworkError extends Error {
  constructor(readonly postgrestError: PostgrestErrorLike) {
    super(postgrestError.message);
    this.name = "SearchNetworkError";
  }
}

/**
 * Runs the hybrid_search SQL function (vector top 20 + full-text top 20,
 * merged with RRF) and returns the top passages, numbered from 1.
 */
export async function searchPassages(
  queryEmbedding: number[],
  queryText: string,
  options: { count?: number; client?: SupabaseClient; mode?: SearchMode } = {},
): Promise<Passage[]> {
  return runSearch("hybrid_search", {
    query_embedding: queryEmbedding,
    query_text: options.mode === "vector" ? "" : queryText,
    match_count: options.count ?? PASSAGE_COUNT,
  }, options.client);
}

/**
 * Keyword-only search, for when the embedding service is at its per-minute
 * limit: the keyword_search SQL function (migration 0007) runs only the
 * full-text half of hybrid_search. hybrid_search cannot take a null vector, so
 * it is a separate function. Every passage's similarity is null.
 */
export async function keywordSearch(
  queryText: string,
  options: { count?: number; client?: SupabaseClient } = {},
): Promise<Passage[]> {
  return runSearch("keyword_search", { query_text: queryText, match_count: options.count ?? PASSAGE_COUNT }, options.client);
}

async function runSearch(
  fn: "hybrid_search" | "keyword_search",
  args: Record<string, unknown>,
  givenClient?: SupabaseClient,
): Promise<Passage[]> {
  const client = givenClient ?? getSupabase();
  const call = async () => {
    const result = await client.rpc(fn, args);
    // supabase-js does not throw when fetch fails: it returns an error whose
    // message is "TypeError: fetch failed" (details hold the cause). Throw it
    // so a network blip gets one retry; a real SQL error does not.
    if (result.error && isFetchFailure(result.error)) throw new SearchNetworkError(result.error);
    return result;
  };
  let data: unknown;
  let error: { message: string; details?: string } | null;
  try {
    ({ data, error } = await retryOnNetworkError(call, {
      isRetryable: (err) => err instanceof SearchNetworkError,
    }));
  } catch (err) {
    if (!(err instanceof SearchNetworkError)) throw err;
    error = err.postgrestError;
  }
  if (error) {
    const detail = error.details ? ` (${error.details.split("\n")[0].slice(0, 200)})` : "";
    throw new SearchError(`${fn} failed: ${error.message}${detail}`, { cause: error });
  }
  const rows = z.array(rowSchema).safeParse(data ?? []);
  if (!rows.success) {
    throw new SearchError(`${fn} returned unexpected rows: ${rows.error.message}`);
  }
  return rows.data.map((row, i) => ({
    n: i + 1,
    id: row.id,
    sourceFile: row.source_file,
    sourceRef: row.source_ref,
    content: row.content,
    score: row.score,
    similarity: row.similarity,
  }));
}

/** The best similarity among the passages, or null when there are none. */
export function topSimilarity(passages: Passage[]): number | null {
  const known = passages.map((p) => p.similarity).filter((s): s is number => s !== null);
  if (known.length === 0) return null;
  return Math.max(...known);
}

/** True when the LLM should be skipped for the fixed Help Desk answer. */
export function isBelowGuard(passages: Passage[], min = MIN_TOP_SIMILARITY): boolean {
  const top = topSimilarity(passages);
  return top === null || top < min;
}

/**
 * What to search for. A follow-up like "the second one" means nothing on its
 * own and would fall under the low-score guard, so with history the visitor's
 * previous question is searched along with it.
 */
export function searchQuery(question: string, history: { role: "user" | "assistant"; content: string }[]): string {
  const previous = history.findLast((turn) => turn.role === "user")?.content;
  return previous ? `${previous.slice(0, 500)}\n${question}` : question;
}

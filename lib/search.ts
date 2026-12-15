import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { getSupabase } from "@/lib/supabase";

/** How many passages go to the LLM (CLAUDE.md). */
export const PASSAGE_COUNT = 6;

/** A search hit numbered 1..n; `n` is the number the model cites as [n]. */
export type Passage = {
  n: number;
  id: number;
  sourceFile: string;
  sourceRef: string;
  content: string;
  /** Reciprocal rank fusion score (k = 60). */
  score: number;
};

const rowSchema = z.object({
  id: z.coerce.number(),
  source_file: z.string(),
  source_ref: z.string(),
  content: z.string(),
  score: z.coerce.number(),
});

export class SearchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SearchError";
  }
}

/**
 * Runs the hybrid_search SQL function (vector top 20 + full-text top 20,
 * merged with RRF) and returns the top passages, numbered from 1.
 */
export async function searchPassages(
  queryEmbedding: number[],
  queryText: string,
  options: { count?: number; client?: SupabaseClient } = {},
): Promise<Passage[]> {
  const client = options.client ?? getSupabase();
  const { data, error } = await client.rpc("hybrid_search", {
    query_embedding: queryEmbedding,
    query_text: queryText,
    match_count: options.count ?? PASSAGE_COUNT,
  });
  if (error) {
    throw new SearchError(`hybrid_search failed: ${error.message}`, { cause: error });
  }
  const rows = z.array(rowSchema).safeParse(data ?? []);
  if (!rows.success) {
    throw new SearchError(`hybrid_search returned unexpected rows: ${rows.error.message}`);
  }
  return rows.data.map((row, i) => ({
    n: i + 1,
    id: row.id,
    sourceFile: row.source_file,
    sourceRef: row.source_ref,
    content: row.content,
    score: row.score,
  }));
}

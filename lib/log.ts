import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Lang } from "@/lib/lang";
import { getSupabase } from "@/lib/supabase";

/**
 * What produced the answer (migration 0004):
 * llm (primary model), llm_fallback (the other provider, after a quota or billing
 * error), help_desk (low-score guard, no LLM call), busy (every usable service at its limit).
 */
export type AnswerKind = "llm" | "llm_fallback" | "help_desk" | "busy";

/** One request_log row. No audio, no transcript text, no IP (CLAUDE.md). */
export type RequestLogRow = {
  /** Random id the kiosk gets in the `done` event, to report first_audio_ms (migration 0005). */
  request_id?: string;
  lang: Lang | null;
  provider: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  stt_ms?: number | null;
  embed_ms: number | null;
  search_ms: number | null;
  first_token_ms: number | null;
  total_ms: number | null;
  first_audio_ms?: number | null;
  tool_calls?: string[];
  answer_kind?: AnswerKind | null;
  /** Best question-to-passage cosine similarity; what the low-score guard compared. */
  top_similarity?: number | null;
  /** A short error code and message; never the visitor's question. */
  error: string | null;
};

/**
 * Inserts the row. Logging must never break an answer, so a failure is written
 * to the server console and swallowed.
 */
export async function writeRequestLog(
  row: RequestLogRow,
  client: SupabaseClient = getSupabase(),
): Promise<void> {
  try {
    const { error } = await client.from("request_log").insert(row);
    if (error) console.error("request_log insert failed:", error.message);
  } catch (err) {
    console.error("request_log insert failed:", err);
  }
}

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Lang } from "@/lib/lang";
import { getSupabase } from "@/lib/supabase";

/**
 * What produced the answer (migrations 0004 and 0007):
 * llm (primary model), llm_fallback (the other provider, after a quota or billing
 * error), help_desk (low-score guard, no LLM call), busy (a limit or billing
 * error nothing could take over), daily_limit (Groq's free daily requests used
 * up), minute_limit (a free per-minute limit stopped the answer).
 */
export type AnswerKind = "llm" | "llm_fallback" | "help_desk" | "busy" | "daily_limit" | "minute_limit";

/** Where the question's vector came from (migration 0007). */
export type EmbedSource = "voyage" | "cloudflare" | "cache" | "keyword_only";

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
  /** Waits-and-retries after a short Groq per-minute 429, over every LLM call of the request. */
  llm_retries?: number;
  /** Of input_tokens, how many came from Groq's prompt cache; null when not reported. */
  cached_input_tokens?: number | null;
  embed_source?: EmbedSource | null;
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

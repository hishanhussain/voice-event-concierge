import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Lang } from "@/lib/lang";
import { getSupabase } from "@/lib/supabase";

/** One request_log row. No audio, no transcript text, no IP (CLAUDE.md). */
export type RequestLogRow = {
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

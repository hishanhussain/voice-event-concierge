import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getEnv } from "@/lib/env";
import type { Lang } from "@/lib/lang";
import { getSupabase } from "@/lib/supabase";

/**
 * Test-only transcript log (migration 0006). Unlike request_log, it keeps what
 * the visitor said and the answer, so voice tests can be checked word by word.
 * Written only when DEBUG_LOG=1, on any server (local, preview or production:
 * kept on while the later milestones are built; M15 turns it off on
 * production before the public demo). Rows are deleted after 7 days.
 */

export type DebugLogRow =
  | {
      kind: "stt";
      lang: Lang;
      heard: string;
      detected: string | null;
      hint: Lang | null;
      scores: Record<string, number> | null;
      stt_ms: number;
    }
  | {
      kind: "chat";
      lang: Lang;
      request_id: string | undefined;
      question: string;
      answer: string;
      answer_kind: string | null;
      top_similarity: number | null;
      sources: { n: number; file: string; ref: string }[];
      error: string | null;
    };

export function debugLogEnabled(): boolean {
  try {
    return getEnv().DEBUG_LOG;
  } catch {
    return false;
  }
}

/** Inserts the row when enabled. Never throws: logging must not break an answer. */
export async function writeDebugLog(row: DebugLogRow, client?: SupabaseClient): Promise<void> {
  if (!debugLogEnabled()) return;
  try {
    // One union row type; the table takes either shape, so the insert sees a plain object.
    const { error } = await (client ?? getSupabase()).from("debug_log").insert(row as Record<string, unknown>);
    if (error) console.error("debug_log insert failed:", error.message);
  } catch (err) {
    console.error("debug_log insert failed:", err);
  }
}

import "server-only";
import { timingSafeEqual } from "node:crypto";
import type { SearchMode } from "@/lib/search";

/**
 * Eval-only switches for /api/chat (M13). eval/run_eval.py sends
 *   x-eval-secret: <EVAL_SECRET>
 *   x-eval-search: vector | hybrid
 * to compare vector-only search with hybrid search on the same data. The
 * switch is honoured only when EVAL_SECRET is set on the server and the header
 * matches it; anything else (no secret configured, wrong or missing header,
 * unknown mode) quietly gives the normal hybrid search, so a visitor cannot
 * change how the kiosk searches.
 */

export const EVAL_SECRET_HEADER = "x-eval-secret";
export const EVAL_SEARCH_HEADER = "x-eval-search";

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The search mode for this request: "vector" only for an eval request with the right secret. */
export function evalSearchMode(headers: Headers, secret: string | undefined): SearchMode {
  if (!secret) return "hybrid";
  const given = headers.get(EVAL_SECRET_HEADER);
  if (given === null || !sameSecret(given, secret)) return "hybrid";
  return headers.get(EVAL_SEARCH_HEADER)?.trim().toLowerCase() === "vector" ? "vector" : "hybrid";
}

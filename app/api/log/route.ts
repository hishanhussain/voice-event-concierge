import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { checkRateLimit } from "@/lib/ratelimit";
import { getSupabase } from "@/lib/supabase";

/**
 * POST /api/log  { request_id, first_audio_ms }
 *
 * The kiosk's timing beacon (navigator.sendBeacon, so the body may arrive as
 * text/plain). first_audio_ms is the time from the kiosk sending the question
 * to /api/chat to the first sound of the answer. It is written to the
 * request_log row that /api/chat made for that question, found by the random
 * request_id it sent in its `done` event (migration 0005).
 *
 * Only a row from the last 10 minutes whose first_audio_ms is still empty is
 * updated, so a replayed or late beacon changes nothing.
 *
 *   204                 accepted (also when no row matched: a beacon gets no answer anyway)
 *   4xx/5xx { error }   bad body, too many requests, database not configured
 */

const MAX_BODY_BYTES = 1_000;
const MAX_ROW_AGE_MS = 10 * 60_000;

const bodySchema = z.object({
  request_id: z.uuid("request_id must be a UUID"),
  first_audio_ms: z.number().int().min(0).max(120_000),
});

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export async function POST(request: Request): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return jsonError(413, "body is too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return jsonError(400, "body must be JSON");
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }

  let supabase: SupabaseClient;
  try {
    supabase = getSupabase();
  } catch (err) {
    console.error(err);
    return jsonError(500, "database is not configured");
  }

  if (!(await checkRateLimit("log", request, supabase))) return jsonError(429, "too many requests");

  const since = new Date(Date.now() - MAX_ROW_AGE_MS).toISOString();
  const { error } = await supabase
    .from("request_log")
    .update({ first_audio_ms: parsed.data.first_audio_ms })
    .eq("request_id", parsed.data.request_id)
    .is("first_audio_ms", null)
    .gte("created_at", since);
  if (error) console.error("/api/log update failed:", error.message);
  return new Response(null, { status: 204 });
}

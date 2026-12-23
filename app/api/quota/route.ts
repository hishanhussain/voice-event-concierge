import "server-only";
import { connection } from "next/server";
import { checkRateLimit } from "@/lib/ratelimit";
import { readQuota } from "@/lib/quota";

/**
 * GET /api/quota
 *   { daily_limit, remaining, reset_seconds, read_at, per_minute }
 *
 * For the kiosk's quiet "Free demo: N of 100 answers left today" line.
 * daily_limit, remaining and reset_seconds are the last reading of Groq's own
 * rate-limit headers (table llm_quota, written by lib/llm/groq.ts), with
 * read_at saying when; all null before the first reading. per_minute is the
 * free per-minute limit closest to full: { service, unit, limit, used,
 * reset_seconds } for Groq's tokens, Voyage's 3 searches or this visitor's
 * own per-IP limit. No keys, no other data.
 *
 * Rate limited like /api/health. Failure: 503 { error }.
 */
export async function GET(request: Request) {
  await connection();
  if (!(await checkRateLimit("quota", request))) {
    return Response.json({ error: "too many requests, please wait a moment" }, { status: 429 });
  }
  try {
    return Response.json(await readQuota(request), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("/api/quota:", err);
    return Response.json({ error: "quota unavailable" }, { status: 503 });
  }
}

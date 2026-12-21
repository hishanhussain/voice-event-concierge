import "server-only";
import { connection } from "next/server";
import { checkRateLimit } from "@/lib/ratelimit";
import { getSupabase } from "@/lib/supabase";

/**
 * GET /api/health            { ok: true }        no database, no limit
 * GET /api/health?deep=1     { ok, search_ms }   runs one real hybrid_search
 *
 * The deep check is for .github/workflows/keepalive.yml: Supabase Free pauses
 * a project after 7 days of low activity, and one search a day keeps it awake.
 * It reuses an embedding already stored in `chunks`, so it spends no Voyage
 * call. It is rate limited like the other public routes. Failure: 503
 * { ok: false, error } so the workflow run fails and shows up in GitHub.
 *
 * connection() makes this run per request instead of being prerendered at
 * build time (Cache Components is on).
 */
export async function GET(request: Request) {
  await connection();
  const deep = new URL(request.url).searchParams.get("deep") === "1";
  if (!deep) return Response.json({ ok: true });

  if (!(await checkRateLimit("health", request))) {
    return Response.json({ ok: false, error: "too many requests, please wait a moment" }, { status: 429 });
  }
  const started = performance.now();
  try {
    const db = getSupabase();
    const stored = await db.from("chunks").select("embedding").limit(1).single();
    if (stored.error || !stored.data?.embedding) {
      throw new Error(`no stored embedding: ${stored.error?.message ?? "chunks is empty"}`);
    }
    const search = await db.rpc("hybrid_search", {
      query_embedding: stored.data.embedding,
      query_text: "parking",
      match_count: 1,
    });
    if (search.error) throw new Error(`hybrid_search failed: ${search.error.message}`);
    const rows = Array.isArray(search.data) ? search.data.length : 0;
    if (rows === 0) throw new Error("hybrid_search returned no rows");
    return Response.json({ ok: true, search_ms: Math.round(performance.now() - started) });
  } catch (err) {
    console.error("/api/health deep:", err);
    return Response.json({ ok: false, error: err instanceof Error ? err.message : "search failed" }, { status: 503 });
  }
}

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getEnv } from "@/lib/env";
import { readGroqQuotaHeaders, VOYAGE_PER_MINUTE, type GroqQuotaReading } from "@/lib/limits";
import { clientIp, RATE_LIMIT_WINDOW_SECONDS, rateLimitKey } from "@/lib/ratelimit";
import { getSupabase } from "@/lib/supabase";

/**
 * Free-plan readings for the kiosk's quota line and limit notices (migration 0007).
 *
 * Groq: every response, the 429 included, carries x-ratelimit-* headers. The
 * last reading per model is kept in memory and saved to the one-row-per-model
 * table `llm_quota`. Readings are only what Groq sent: when the headers are
 * missing nothing is stored, and nothing is ever estimated.
 *
 * Voyage sends no such headers, so its per-minute use is counted from our own
 * request_log rows (embed_source "voyage"). Our own per-IP limit is read from
 * the `rate_limits` row that hit_rate_limit keeps.
 */

const lastReadings = new Map<string, GroqQuotaReading>();
const pendingWrites = new Set<Promise<void>>();

async function saveReading(model: string, r: GroqQuotaReading, client: SupabaseClient): Promise<void> {
  try {
    const { error } = await client.from("llm_quota").upsert(
      {
        model,
        daily_limit: r.dailyLimit,
        remaining: r.remaining,
        reset_seconds: r.resetSeconds,
        minute_token_limit: r.minuteTokenLimit,
        minute_tokens_remaining: r.minuteTokensRemaining,
        minute_reset_seconds: r.minuteResetSeconds,
        read_at: r.readAt,
      },
      { onConflict: "model" },
    );
    if (error) console.error("llm_quota upsert failed:", error.message);
  } catch (err) {
    console.error("llm_quota upsert failed:", err);
  }
}

/**
 * Reads Groq's headers from one response. Returns the reading, or null when the
 * headers were missing. The database write runs in the background; the chat
 * route awaits settleQuotaWrites() before its stream closes.
 */
export function recordGroqHeaders(
  model: string,
  headers: { get(name: string): string | null } | null | undefined,
  client?: SupabaseClient,
): GroqQuotaReading | null {
  const reading = readGroqQuotaHeaders(headers);
  if (!reading) return null;
  lastReadings.set(model, reading);
  let db: SupabaseClient;
  try {
    db = client ?? getSupabase();
  } catch (err) {
    console.error("llm_quota: no database:", err);
    return reading;
  }
  const write = saveReading(model, reading, db);
  pendingWrites.add(write);
  void write.finally(() => pendingWrites.delete(write));
  return reading;
}

/** The last reading this server instance saw for the model, if any. */
export function lastGroqReading(model: string): GroqQuotaReading | undefined {
  return lastReadings.get(model);
}

/** Waits for quota writes still in flight (logging must finish before a serverless function ends). */
export async function settleQuotaWrites(): Promise<void> {
  await Promise.allSettled([...pendingWrites]);
}

/** For tests. */
export function resetQuotaMemory(): void {
  lastReadings.clear();
  pendingWrites.clear();
}

/** One per-minute limit, as /api/quota returns it. */
export type PerMinuteReading = {
  service: "groq" | "voyage" | "kiosk";
  unit: "requests" | "tokens";
  limit: number;
  used: number;
  reset_seconds: number;
};

export type QuotaResponse = {
  daily_limit: number | null;
  remaining: number | null;
  reset_seconds: number | null;
  read_at: string | null;
  per_minute: PerMinuteReading | null;
};

const secondsSince = (iso: string, now: number) => Math.max(0, (now - Date.parse(iso)) / 1000);

type QuotaRow = {
  daily_limit: number | null;
  remaining: number | null;
  reset_seconds: number | null;
  read_at: string | null;
  minute_token_limit: number | null;
  minute_tokens_remaining: number | null;
  minute_reset_seconds: number | null;
};

function groqMinute(row: QuotaRow, now: number): PerMinuteReading | null {
  if (row.minute_token_limit === null || row.minute_tokens_remaining === null || row.read_at === null) return null;
  const left = (row.minute_reset_seconds ?? 60) - secondsSince(row.read_at, now);
  // The window refilled since the reading: nothing used that we know of.
  if (left <= 0) return { service: "groq", unit: "tokens", limit: row.minute_token_limit, used: 0, reset_seconds: 0 };
  return {
    service: "groq",
    unit: "tokens",
    limit: row.minute_token_limit,
    used: Math.max(0, row.minute_token_limit - row.minute_tokens_remaining),
    reset_seconds: Math.ceil(left),
  };
}

async function voyageMinute(client: SupabaseClient, now: number): Promise<PerMinuteReading | null> {
  const since = new Date(now - 60_000).toISOString();
  const { data, error } = await client
    .from("request_log")
    .select("created_at")
    .eq("embed_source", "voyage")
    .gte("created_at", since)
    .order("created_at", { ascending: true });
  if (error || !Array.isArray(data)) return null;
  const rows = data as { created_at: string }[];
  const oldest = rows[0]?.created_at;
  return {
    service: "voyage",
    unit: "requests",
    limit: VOYAGE_PER_MINUTE,
    used: rows.length,
    reset_seconds: oldest ? Math.max(0, Math.ceil(60 - secondsSince(oldest, now))) : 0,
  };
}

/** This visitor's own per-IP count for /api/chat, from the row hit_rate_limit keeps. */
async function kioskMinute(client: SupabaseClient, request: Request, now: number): Promise<PerMinuteReading | null> {
  const env = getEnv();
  const key = rateLimitKey("chat", clientIp(request.headers), env.SUPABASE_SERVICE_ROLE_KEY);
  const { data, error } = await client.from("rate_limits").select("window_start, count").eq("key", key).maybeSingle();
  if (error) return null;
  const row = data as { window_start: string; count: number } | null;
  const limit = env.RATE_LIMIT_PER_MIN;
  if (!row) return { service: "kiosk", unit: "requests", limit, used: 0, reset_seconds: 0 };
  const left = RATE_LIMIT_WINDOW_SECONDS - secondsSince(row.window_start, now);
  if (left <= 0) return { service: "kiosk", unit: "requests", limit, used: 0, reset_seconds: 0 };
  return { service: "kiosk", unit: "requests", limit, used: row.count, reset_seconds: Math.ceil(left) };
}

/** Seconds until this visitor's per-IP window for `route` ends; null when unknown. */
export async function ownLimitResetSeconds(
  route: string,
  request: Request,
  client: SupabaseClient = getSupabase(),
): Promise<number | null> {
  try {
    const env = getEnv();
    const key = rateLimitKey(route, clientIp(request.headers), env.SUPABASE_SERVICE_ROLE_KEY);
    const { data, error } = await client.from("rate_limits").select("window_start").eq("key", key).maybeSingle();
    const row = data as { window_start: string } | null;
    if (error || !row) return null;
    return Math.max(1, Math.ceil(RATE_LIMIT_WINDOW_SECONDS - secondsSince(row.window_start, Date.now())));
  } catch {
    return null;
  }
}

/** The closest-to-full of several per-minute readings (used / limit). */
export function closestToLimit(readings: (PerMinuteReading | null)[]): PerMinuteReading | null {
  let best: PerMinuteReading | null = null;
  for (const r of readings) {
    if (!r || r.limit <= 0) continue;
    if (!best || r.used / r.limit > best.used / best.limit) best = r;
  }
  return best;
}

/** What GET /api/quota returns: Groq's daily reading and the nearest per-minute limit. Nothing else. */
export async function readQuota(
  request: Request,
  options: { client?: SupabaseClient; model?: string; now?: number } = {},
): Promise<QuotaResponse> {
  const client = options.client ?? getSupabase();
  const model = options.model ?? getEnv().GROQ_LLM_MODEL;
  const now = options.now ?? Date.now();
  const { data } = await client
    .from("llm_quota")
    .select(
      "daily_limit, remaining, reset_seconds, read_at, minute_token_limit, minute_tokens_remaining, minute_reset_seconds",
    )
    .eq("model", model)
    .maybeSingle();
  const row = (data as QuotaRow | null) ?? null;
  const readings = await Promise.all([
    row ? Promise.resolve(groqMinute(row, now)) : Promise.resolve(null),
    voyageMinute(client, now).catch(() => null),
    kioskMinute(client, request, now).catch(() => null),
  ]);
  return {
    daily_limit: row?.daily_limit ?? null,
    remaining: row?.remaining ?? null,
    reset_seconds: row?.reset_seconds ?? null,
    read_at: row?.read_at ?? null,
    per_minute: closestToLimit(readings),
  };
}

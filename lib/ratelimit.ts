import "server-only";
import { createHmac } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getEnv } from "@/lib/env";
import { getSupabase } from "@/lib/supabase";

/**
 * Per-IP rate limit backed by the hit_rate_limit SQL function (a fixed-window
 * counter in `rate_limits`). The key is an HMAC of the route and the IP, so the
 * table never holds an IP address (CLAUDE.md). The HMAC secret is the service
 * role key: server-only and always set, so a key cannot be reversed by hashing
 * every IPv4 address.
 *
 * If the counter itself fails (database down), the request is let through and
 * the failure is logged: the limit protects free quotas, and every route it
 * guards has its own checks.
 */

export const RATE_LIMIT_WINDOW_SECONDS = 60;

/** The client IP as Vercel (or a local proxy) reports it. "unknown" groups clients with no header. */
export function clientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip")?.trim() || "unknown";
}

export function rateLimitKey(route: string, ip: string, secret: string): string {
  return `${route}:${createHmac("sha256", secret).update(`${route}|${ip}`).digest("hex").slice(0, 32)}`;
}

/** True if the request may go ahead; false once the IP passed the per-minute limit. */
export async function checkRateLimit(
  route: string,
  request: Request,
  client: SupabaseClient = getSupabase(),
): Promise<boolean> {
  try {
    const env = getEnv();
    const key = rateLimitKey(route, clientIp(request.headers), env.SUPABASE_SERVICE_ROLE_KEY);
    const { data, error } = await client.rpc("hit_rate_limit", {
      key,
      window_seconds: RATE_LIMIT_WINDOW_SECONDS,
      max_hits: env.RATE_LIMIT_PER_MIN,
    });
    if (error) {
      console.error(`rate limit check failed for ${route}:`, error.message);
      return true;
    }
    return data !== false;
  } catch (err) {
    console.error(`rate limit check failed for ${route}:`, err);
    return true;
  }
}

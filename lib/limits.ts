import type { Lang } from "@/lib/lang";

/**
 * Free-plan limits, read from what the providers send back. Pure functions
 * (no server imports): the chat route, the Groq provider and the kiosk screen
 * all use them.
 *
 * Groq's free `openai/gpt-oss-120b` allows 8,000 tokens a minute and 100
 * requests a day (measured, see CLAUDE.md). A 429 names the limit it hit:
 *   "... on tokens per minute (TPM): Limit 8000, Used 7591, Requested 1544. Please try again in 8.25s."
 *   "... on requests per day (RPD): Limit 100, Used 100, Requested 1. Please try again in 14m24s."
 * and carries retry-after (seconds) and x-ratelimit-* headers.
 */

/** A per-minute 429 waits and retries once only if the wait is this short (seconds). */
export const MAX_RETRY_WAIT_SECONDS = 6;
/** Added to the wait before the one retry, so it lands after the window refills. */
export const RETRY_MARGIN_MS = 250;
/** Voyage with no payment method: 3 requests a minute. It sends no rate-limit headers. */
export const VOYAGE_PER_MINUTE = 3;

export type LimitScope = "minute" | "daily";
export type LimitUnit = "requests" | "tokens";

/** What a 429 says about the limit it hit. Unknown parts are null, never guessed. */
export type RateLimitInfo = {
  /** null when the message and headers do not say. */
  scope: LimitScope | null;
  unit: LimitUnit | null;
  /** The limit's size, e.g. 8000 (tokens a minute) or 100 (requests a day). */
  limit: number | null;
  /** How long until a retry can work, in seconds. */
  waitSeconds: number | null;
};

/** Groq's durations: "1.7s", "2m59.56s", "7h12m", "500ms", or a bare number of seconds. */
export function parseGroqDuration(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const text = raw.trim();
  if (text === "") return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  let total = 0;
  let matched = "";
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    const n = Number(m[1]);
    total += m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : m[2] === "s" ? n : n / 1000;
    matched += m[0];
  }
  return matched === text ? total : null;
}

type HeaderSource = { get(name: string): string | null } | null | undefined;

function header(headers: HeaderSource, name: string): string | null {
  try {
    return headers?.get(name) ?? null;
  } catch {
    return null;
  }
}

function intHeader(headers: HeaderSource, name: string): number | null {
  const v = header(headers, name);
  if (v === null || !/^\d+$/.test(v.trim())) return null;
  return Number(v.trim());
}

/** Reads a Groq 429: which limit, its size, and how long to wait. */
export function classifyGroqRateLimit(message: string, headers?: HeaderSource): RateLimitInfo {
  const text = message.toLowerCase();
  let scope: LimitScope | null = null;
  let unit: LimitUnit | null = null;
  if (/per day|\b(rpd|tpd)\b/.test(text)) scope = "daily";
  else if (/per minute|\b(rpm|tpm)\b/.test(text)) scope = "minute";
  if (/tokens per|\b(tpm|tpd)\b/.test(text)) unit = "tokens";
  else if (/requests per|\b(rpm|rpd)\b/.test(text)) unit = "requests";
  // No wording to go by: the daily request counter at 0 means the day's quota is gone.
  if (scope === null && intHeader(headers, "x-ratelimit-remaining-requests") === 0) {
    scope = "daily";
    unit = "requests";
  }

  const limitMatch = /limit\s+(\d+)/.exec(text);
  const limit = limitMatch ? Number(limitMatch[1]) : null;

  const retryAfter = parseGroqDuration(header(headers, "retry-after"));
  const fromMessage = parseGroqDuration(/try again in\s+([0-9hms.]+)/.exec(text)?.[1]);
  const fromReset =
    unit === "tokens"
      ? parseGroqDuration(header(headers, "x-ratelimit-reset-tokens"))
      : scope === "daily"
        ? parseGroqDuration(header(headers, "x-ratelimit-reset-requests"))
        : null;
  // Daily: when the count refills (x-ratelimit-reset-requests). Per minute: retry-after.
  const waitSeconds = scope === "daily" ? (fromReset ?? retryAfter ?? fromMessage) : (retryAfter ?? fromReset ?? fromMessage);
  return { scope, unit, limit, waitSeconds };
}

/** One reading of Groq's rate-limit headers. Only what the headers say; never estimated. */
export type GroqQuotaReading = {
  /** Requests a day for the model (x-ratelimit-limit-requests). */
  dailyLimit: number;
  /** Requests left today (x-ratelimit-remaining-requests). */
  remaining: number;
  /** Seconds until the daily count refills (x-ratelimit-reset-requests), rounded up. */
  resetSeconds: number | null;
  /** Tokens a minute (x-ratelimit-limit-tokens), when sent. */
  minuteTokenLimit: number | null;
  minuteTokensRemaining: number | null;
  minuteResetSeconds: number | null;
  readAt: string;
};

/** null when the daily headers are missing: nothing is stored then. */
export function readGroqQuotaHeaders(headers: HeaderSource, now: Date = new Date()): GroqQuotaReading | null {
  const dailyLimit = intHeader(headers, "x-ratelimit-limit-requests");
  const remaining = intHeader(headers, "x-ratelimit-remaining-requests");
  if (dailyLimit === null || remaining === null) return null;
  const reset = parseGroqDuration(header(headers, "x-ratelimit-reset-requests"));
  const minuteReset = parseGroqDuration(header(headers, "x-ratelimit-reset-tokens"));
  return {
    dailyLimit,
    remaining,
    resetSeconds: reset === null ? null : Math.ceil(reset),
    minuteTokenLimit: intHeader(headers, "x-ratelimit-limit-tokens"),
    minuteTokensRemaining: intHeader(headers, "x-ratelimit-remaining-tokens"),
    minuteResetSeconds: minuteReset === null ? null : Math.ceil(minuteReset),
    readAt: now.toISOString(),
  };
}

function arabicCount(n: number, one: string, two: string, few: string, many: string): string {
  if (n === 1) return one;
  if (n === 2) return two;
  if (n >= 3 && n <= 10) return `${n} ${few}`;
  return `${n} ${many}`;
}

/** A wait in plain words: "about 15 minutes", "about 3 hours" (and the Arabic). */
/**
 * A number of seconds in Arabic with the right noun form: ثانية واحدة,
 * ثانيتين, 3 to 10 ثوانٍ, 11 and up ثانية ("8 ثانية" is wrong).
 */
export function arabicSeconds(n: number): string {
  if (n === 1) return "ثانية واحدة";
  if (n === 2) return "ثانيتين";
  if (n >= 3 && n <= 10) return `${n} ثوانٍ`;
  return `${n} ثانية`;
}

export function formatWait(seconds: number, lang: Lang): string {
  const s = Math.max(0, seconds);
  const minutes = Math.max(1, Math.round(s / 60));
  if (minutes < 60) {
    if (lang === "ar") return `حوالي ${arabicCount(minutes, "دقيقة واحدة", "دقيقتين", "دقائق", "دقيقة")}`;
    return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  const hours = Math.max(1, Math.round(s / 3600));
  if (lang === "ar") return `حوالي ${arabicCount(hours, "ساعة واحدة", "ساعتين", "ساعات", "ساعة")}`;
  return `about ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/** Shown and sent with a minute_limit or daily_limit answer, so the screen can count down. */
export type LimitNotice = {
  service: "groq" | "voyage" | "kiosk";
  scope: LimitScope;
  unit: LimitUnit | null;
  limit: number | null;
  /** Seconds until it refills, rounded up; null when no reading says. */
  reset_seconds: number | null;
};

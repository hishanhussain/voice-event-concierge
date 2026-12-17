import "server-only";

/**
 * Network-level failures: fetch threw before any HTTP status came back
 * ("fetch failed"). Usually Node reusing a keep-alive socket the far end has
 * already closed, or a short DNS / Wi-Fi blip. These fail in milliseconds and
 * never reach the provider, so one quick retry is safe and costs no quota.
 * HTTP errors (429, 500, ...) are never retried here.
 */

/** True for a fetch that failed on the network, not for an abort by the caller. */
export function isNetworkError(err: unknown): boolean {
  return err instanceof TypeError && err.name !== "AbortError";
}

/** "fetch failed (ECONNRESET: other side closed)": the cause is what tells you why. */
export function describeNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause as { code?: unknown; message?: unknown } | undefined;
  const parts = [cause?.code, cause?.message].filter((x): x is string => typeof x === "string" && x !== "");
  return parts.length > 0 ? `${err.message} (${parts.join(": ")})` : err.message;
}

export const NETWORK_RETRY_DELAY_MS = 300;

/**
 * A failed DNS lookup gets two slower retries instead. On this Windows dev box
 * the first lookup after a quiet spell sometimes fails (ENOTFOUND), and Windows
 * caches that failure briefly, so a retry 300 ms later failed the same way.
 */
export const DNS_RETRY_DELAYS_MS = [1000, 2000] as const;

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);

/** True when the error, or anything in its `cause` chain, is a failed DNS lookup. */
export function isDnsError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current instanceof Object; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && DNS_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `attempt`, and again after a pause if it failed on the network: once
 * after `delayMs` (default 300 ms), or for a DNS failure up to twice, after
 * `dnsDelaysMs` (default 1 s, then 2 s). `isRetryable` decides what counts;
 * the default is a thrown network error. Never retries once `signal` is aborted.
 */
export async function retryOnNetworkError<T>(
  attempt: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    delayMs?: number;
    dnsDelaysMs?: readonly number[];
    isRetryable?: (err: unknown) => boolean;
  } = {},
): Promise<T> {
  const isRetryable = options.isRetryable ?? isNetworkError;
  let delays: readonly number[] | null = null;
  for (let tries = 0; ; tries++) {
    try {
      return await attempt();
    } catch (err) {
      if (options.signal?.aborted || !isRetryable(err)) throw err;
      delays ??= isDnsError(err)
        ? (options.dnsDelaysMs ?? DNS_RETRY_DELAYS_MS)
        : [options.delayMs ?? NETWORK_RETRY_DELAY_MS];
      const delay = delays[tries];
      if (delay === undefined) throw err;
      console.warn(`network error, retry ${tries + 1} of ${delays.length}: ${describeNetworkError(err)}`);
      await sleep(delay);
      if (options.signal?.aborted) throw err;
    }
  }
}

/** fetch, retried on a network-level failure (see retryOnNetworkError). */
export function fetchWithNetworkRetry(url: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
  return retryOnNetworkError(() => fetch(url, init), { signal: init.signal });
}

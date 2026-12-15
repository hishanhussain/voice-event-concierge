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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `attempt`, and once more after a short pause if it failed on the
 * network. `isRetryable` decides what counts; the default is a thrown
 * network error. Never retries once `signal` is aborted.
 */
export async function retryOnNetworkError<T>(
  attempt: () => Promise<T>,
  options: { signal?: AbortSignal; delayMs?: number; isRetryable?: (err: unknown) => boolean } = {},
): Promise<T> {
  const isRetryable = options.isRetryable ?? isNetworkError;
  try {
    return await attempt();
  } catch (err) {
    if (options.signal?.aborted || !isRetryable(err)) throw err;
    console.warn(`network error, retrying once: ${describeNetworkError(err)}`);
    await sleep(options.delayMs ?? NETWORK_RETRY_DELAY_MS);
    if (options.signal?.aborted) throw err;
    return attempt();
  }
}

/** fetch with one retry on a network-level failure. */
export function fetchWithNetworkRetry(url: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
  return retryOnNetworkError(() => fetch(url, init), { signal: init.signal });
}

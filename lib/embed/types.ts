/** Both providers return 1024-dim vectors (matches chunks.embedding). */
export const EMBED_DIM = 1024;

export type EmbedProviderName = "voyage" | "cloudflare";

/**
 * - rate_limit: 429. Voyage without a card allows about 3 requests a minute.
 * - billing: the provider wants payment. Stop; never add a card.
 * - other: auth, network, bad response.
 */
export type EmbedErrorKind = "rate_limit" | "billing" | "other";

export class EmbedError extends Error {
  readonly kind: EmbedErrorKind;
  readonly provider: EmbedProviderName;
  readonly status: number | undefined;

  constructor(
    provider: EmbedProviderName,
    kind: EmbedErrorKind,
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "EmbedError";
    this.provider = provider;
    this.kind = kind;
    this.status = status;
  }
}

/** Same rules as ingest/embedders.py: a 429 that says "rate limit" is only a rate limit. */
const QUOTA_WORDS = ["allocation", "neurons", "exhausted", "quota exceeded", "insufficient", "free tokens"];
const BILLING_WORDS = ["billing", "payment", "insufficient", "credit", "quota"];

export function classifyEmbedHttpError(status: number, body: string): EmbedErrorKind {
  const text = body.toLowerCase();
  if (status === 402) return "billing";
  if ((status === 401 || status === 403) && BILLING_WORDS.some((w) => text.includes(w))) {
    return "billing";
  }
  if (status === 429) {
    if (text.includes("rate limit")) return "rate_limit";
    return QUOTA_WORDS.some((w) => text.includes(w)) ? "billing" : "rate_limit";
  }
  return "other";
}

export async function throwForStatus(provider: EmbedProviderName, res: Response): Promise<void> {
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  const kind = classifyEmbedHttpError(res.status, body);
  throw new EmbedError(provider, kind, `${provider}: HTTP ${res.status}: ${body.slice(0, 300)}`, res.status);
}

export function checkVector(provider: EmbedProviderName, vector: unknown): number[] {
  if (
    !Array.isArray(vector) ||
    vector.length !== EMBED_DIM ||
    !vector.every((x): x is number => typeof x === "number")
  ) {
    const size = Array.isArray(vector) ? vector.length : typeof vector;
    throw new EmbedError(provider, "other", `${provider} returned a vector of size ${size}, expected ${EMBED_DIM}`);
  }
  return vector;
}

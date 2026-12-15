import "server-only";
import { checkVector, EmbedError, throwForStatus } from "@/lib/embed/types";

export const CLOUDFLARE_MODEL = "@cf/baai/bge-m3";

/** One query embedding from Workers AI bge-m3 (same model as the ingest). Not retried. */
export async function cloudflareEmbedQuery(
  text: string,
  options: { accountId: string; apiToken: string; signal?: AbortSignal },
): Promise<number[]> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/run/${CLOUDFLARE_MODEL}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: [text] }),
    signal: options.signal,
  });
  await throwForStatus("cloudflare", res);
  const body = (await res.json()) as {
    success?: boolean;
    errors?: unknown;
    result?: { data?: unknown[] };
  };
  if (!body.success) {
    throw new EmbedError("cloudflare", "other", `cloudflare: ${JSON.stringify(body.errors)}`);
  }
  return checkVector("cloudflare", body.result?.data?.[0]);
}

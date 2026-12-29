/**
 * Fills query_embedding_cache (migration 0007) ahead of time, so the questions
 * visitors ask most cost no Voyage call at the kiosk.
 *
 *   npm run warm-cache
 *
 * Embeds the six suggested questions per language (SUGGESTED_QUESTIONS in
 * lib/ui-text.ts) and every question in eval/questions.jsonl if it exists.
 * Voyage with no payment method allows 3 requests a minute, so calls are
 * paced at one every 21 seconds; questions already cached are skipped
 * without a call. The key and the text embedded match what /api/chat does
 * (lib/embed/cacheKey.ts, diacritics stripped), so the kiosk finds them.
 *
 * Reads SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and the VOYAGE_* settings
 * from .env.local. Like load_sessions.ts it builds its own clients: the app's
 * lib/supabase.ts and lib/embed/voyage.ts are server-only for Next.js.
 *
 * A Voyage 429 waits one minute and tries that question once more; a second
 * 429, or a billing or quota error, stops the script (CLAUDE.md no-spend rule).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { embeddingCacheKey } from "../lib/embed/cacheKey";
import { stripArabicDiacritics } from "../lib/lang";
import { SUGGESTED_QUESTIONS } from "../lib/ui-text";

const root = resolve(__dirname, "..");
const PACE_MS = 21_000;
const EMBED_DIM = 1024;

try {
  process.loadEnvFile(resolve(root, ".env.local"));
} catch {
  // No .env.local: fall back to variables already set in the shell.
}

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const envResult = z
  .object({
    SUPABASE_URL: z.url(),
    SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
    EMBEDDINGS_PROVIDER: z.preprocess(emptyToUndefined, z.enum(["voyage", "cloudflare"]).default("voyage")),
    VOYAGE_API_KEY: z.string().min(1),
    VOYAGE_MODEL: z.preprocess(emptyToUndefined, z.string().min(1).default("voyage-4")),
    VOYAGE_BASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  })
  .safeParse(process.env);

if (!envResult.success) {
  console.error(
    "Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and VOYAGE_API_KEY in .env.local first.\n" +
      envResult.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n"),
  );
  process.exit(1);
}
const env = envResult.data;
if (env.EMBEDDINGS_PROVIDER !== "voyage") {
  console.error("warm-cache paces for Voyage's free limit; EMBEDDINGS_PROVIDER is not voyage, so there is nothing to do.");
  process.exit(1);
}

/** Same rule as lib/embed/voyage.ts: Atlas "al-" keys only work on the Atlas host. */
function voyageUrl(): string {
  if (env.VOYAGE_BASE_URL) {
    const url = new URL(env.VOYAGE_BASE_URL);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path === "" ? "/v1" : path}/embeddings`;
  }
  return `${env.VOYAGE_API_KEY.startsWith("al-") ? "https://ai.mongodb.com/v1" : "https://api.voyageai.com/v1"}/embeddings`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class StopError extends Error {}

async function embed(text: string, retried = false): Promise<number[]> {
  const res = await fetch(voyageUrl(), {
    method: "POST",
    headers: { Authorization: `Bearer ${env.VOYAGE_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ input: [text], model: env.VOYAGE_MODEL, input_type: "query", output_dimension: EMBED_DIM }),
  });
  if (res.status === 429 && !retried) {
    const body = (await res.text()).toLowerCase();
    if (/quota|billing|payment|insufficient|free tokens/.test(body) && !body.includes("rate limit")) {
      throw new StopError(`Voyage says the quota is used up: ${body.slice(0, 200)}`);
    }
    console.log("  Voyage per-minute limit; waiting 60 s and trying once more");
    await sleep(60_000);
    return embed(text, true);
  }
  if (!res.ok) {
    throw new StopError(`Voyage HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const json = (await res.json()) as { data?: { embedding?: unknown }[] };
  const v = json.data?.[0]?.embedding;
  if (!Array.isArray(v) || v.length !== EMBED_DIM) throw new StopError("Voyage returned no 1024-dim vector");
  return v as number[];
}

function evalQuestions(): string[] {
  const file = resolve(root, "eval", "questions.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => (JSON.parse(line) as { question?: unknown }).question)
    .filter((q): q is string => typeof q === "string" && q.trim() !== "");
}

async function main() {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  // What /api/chat embeds for a first question: the text with Arabic diacritics stripped.
  const all = [...SUGGESTED_QUESTIONS.en, ...SUGGESTED_QUESTIONS.ar, ...evalQuestions()].map(stripArabicDiacritics);
  const byKey = new Map<string, string>();
  for (const q of all) byKey.set(embeddingCacheKey("voyage", env.VOYAGE_MODEL, q), q);
  console.log(`${byKey.size} distinct questions (${all.length} before removing repeats).`);

  let cached = 0;
  let added = 0;
  let lastCall = 0;
  let i = 0;
  for (const [key, question] of byKey) {
    i += 1;
    const label = `[${String(i).padStart(2)}/${byKey.size}]`;
    const { data, error } = await supabase.from("query_embedding_cache").select("key").eq("key", key).maybeSingle();
    if (error) throw new StopError(`query_embedding_cache read failed: ${error.message} (is migration 0007 applied?)`);
    if (data) {
      cached += 1;
      console.log(`${label} already cached`);
      continue;
    }
    const wait = lastCall + PACE_MS - Date.now();
    if (lastCall > 0 && wait > 0) await sleep(wait);
    lastCall = Date.now();
    const vector = await embed(question);
    const put = await supabase.from("query_embedding_cache").upsert({ key, embedding: JSON.stringify(vector) }, { onConflict: "key" });
    if (put.error) throw new StopError(`query_embedding_cache write failed: ${put.error.message}`);
    added += 1;
    console.log(`${label} embedded and cached`);
  }
  console.log(`Done: ${added} added, ${cached} were already cached, ${byKey.size} in all.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

import "server-only";
import { z } from "zod";

/**
 * Every environment variable listed in CLAUDE.md, checked with zod.
 *
 * Empty strings (as copied from .env.example) count as "not set".
 * Keys are required only for the provider that is switched on, so moving to a
 * fallback is one env var change and does not need the other provider's key.
 *
 * Validation runs on the first call to getEnv(), not at import time, so
 * `next build` and routes that need no secrets (e.g. /api/health) work before
 * the keys exist. Any server code that reads a variable must go through getEnv().
 */

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalSecret = z.preprocess(emptyToUndefined, z.string().min(1).optional());
const withDefault = (fallback: string) =>
  z.preprocess(emptyToUndefined, z.string().min(1).default(fallback));

export const envSchema = z
  .object({
    // LLM
    LLM_PROVIDER: z.preprocess(emptyToUndefined, z.enum(["groq", "anthropic"]).default("groq")),
    ANTHROPIC_API_KEY: optionalSecret,
    ANTHROPIC_MODEL: withDefault("claude-haiku-5-5"),
    GROQ_API_KEY: optionalSecret,
    GROQ_LLM_MODEL: withDefault("openai/gpt-oss-120b"),
    // The eval judge (eval/judge.py): another free model, so it has its own daily limit.
    GROQ_JUDGE_MODEL: withDefault("qwen/qwen3.8-27b"),

    // Speech
    GROQ_STT_MODEL: withDefault("whisper-large-v3-turbo"),
    GROQ_TTS_EN_MODEL: withDefault("canopylabs/orpheus-v1-english"),
    GROQ_TTS_AR_MODEL: withDefault("canopylabs/orpheus-arabic-saudi"),
    TTS_PROVIDER: z.preprocess(emptyToUndefined, z.enum(["browser", "orpheus"]).default("browser")),

    // Embeddings
    EMBEDDINGS_PROVIDER: z.preprocess(
      emptyToUndefined,
      z.enum(["voyage", "cloudflare"]).default("voyage"),
    ),
    VOYAGE_API_KEY: optionalSecret,
    VOYAGE_MODEL: withDefault("voyage-4"),
    // Unset: picked from the key, like ingest/embedders.py (Atlas "al-" keys use
    // https://ai.mongodb.com/v1, others https://api.voyageai.com/v1).
    VOYAGE_BASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
    CLOUDFLARE_ACCOUNT_ID: optionalSecret,
    CLOUDFLARE_API_TOKEN: optionalSecret,

    // Supabase (server only)
    SUPABASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
    SUPABASE_SERVICE_ROLE_KEY: optionalSecret,

    // App
    NEXT_PUBLIC_SITE_URL: z.preprocess(emptyToUndefined, z.url().default("http://localhost:3000")),
    RATE_LIMIT_PER_MIN: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().positive().default(10),
    ),
    // Test only: 1 keeps what was said and the answer in debug_log (lib/debugLog.ts).
    // Ignored on Vercel production. Set it on Preview only.
    DEBUG_LOG: z.preprocess(emptyToUndefined, z.enum(["0", "1"]).default("0")).transform((v) => v === "1"),
    // Dev only: 1 makes every Groq call fail as if the day's 100 requests were used,
    // to see the "daily limit" card. Does nothing unless NODE_ENV is development.
    GROQ_FORCE_DAILY_LIMIT: z
      .preprocess(emptyToUndefined, z.enum(["0", "1"]).default("0"))
      .transform((v) => v === "1"),
    // The demo video's URL, for the "daily limit" card's link. Empty hides the link.
    NEXT_PUBLIC_DEMO_VIDEO_URL: z.preprocess(emptyToUndefined, z.url().optional()),
    EVAL_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(32, "must be at least 32 characters").optional(),
    ),
  })
  .superRefine((env, ctx) => {
    const requireKey = (key: keyof typeof env, reason: string) => {
      if (env[key] === undefined) {
        ctx.addIssue({ code: "custom", path: [key], message: `required ${reason}` });
      }
    };

    // Presence is checked here rather than in the object above, because zod skips
    // this refine step when a field above fails, and the error would then miss
    // the provider keys. This way one error lists everything that is missing.
    requireKey("SUPABASE_URL", "(database)");
    requireKey("SUPABASE_SERVICE_ROLE_KEY", "(database)");
    // Groq is always used for speech to text.
    requireKey("GROQ_API_KEY", "(Groq Whisper speech to text)");
    if (env.LLM_PROVIDER === "anthropic") {
      requireKey(
        "ANTHROPIC_API_KEY",
        "when LLM_PROVIDER=anthropic (no Anthropic credit on this account: set LLM_PROVIDER=groq)",
      );
    }
    if (env.EMBEDDINGS_PROVIDER === "voyage") {
      requireKey("VOYAGE_API_KEY", "when EMBEDDINGS_PROVIDER=voyage");
    } else {
      requireKey("CLOUDFLARE_ACCOUNT_ID", "when EMBEDDINGS_PROVIDER=cloudflare");
      requireKey("CLOUDFLARE_API_TOKEN", "when EMBEDDINGS_PROVIDER=cloudflare");
    }
  });

type ParsedEnv = z.infer<typeof envSchema>;

/** After parseEnv succeeds, the always-required values are known to be set. */
export type Env = ParsedEnv & {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  GROQ_API_KEY: string;
};

/** Parses a raw env object. Throws one error that lists every bad variable. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map(
      (issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new Error(
      `Invalid environment variables:\n${lines.join("\n")}\n` +
        "Copy .env.example to .env.local and fill in the missing values (see CLAUDE.md).",
    );
  }
  return result.data as Env;
}

let cached: Env | undefined;

/** The validated env for server code. Validates once, on first use. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

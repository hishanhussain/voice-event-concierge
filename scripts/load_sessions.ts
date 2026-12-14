/**
 * Loads data/agenda.csv into the `sessions` table.
 *
 *   npm run load:sessions
 *
 * Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from .env.local. Upserts on
 * session_id, so running it again is safe. This is a one-off CLI script, not
 * app code, so it builds its own client instead of importing lib/supabase.ts
 * (which is marked server-only for Next.js).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { parseAgenda } from "./agenda";

const root = resolve(__dirname, "..");

try {
  process.loadEnvFile(resolve(root, ".env.local"));
} catch {
  // No .env.local: fall back to variables already set in the shell.
}

const envSchema = z.object({
  SUPABASE_URL: z.url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
});
type ScriptEnv = z.infer<typeof envSchema>;

const envResult = envSchema.safeParse(process.env);

if (!envResult.success) {
  console.error(
    "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local first.\n" +
      envResult.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n"),
  );
  process.exit(1);
}

async function main(env: ScriptEnv) {
  const sessions = parseAgenda(readFileSync(resolve(root, "data/agenda.csv"), "utf8"));

  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { error } = await supabase.from("sessions").upsert(sessions, { onConflict: "session_id" });
  if (error) throw new Error(`Upsert failed: ${error.message}`);

  const { count, error: countError } = await supabase
    .from("sessions")
    .select("*", { count: "exact", head: true });
  if (countError) throw new Error(`Count failed: ${countError.message}`);

  const bookable = sessions.filter((s) => s.seat_limit !== null).map((s) => s.session_id);
  console.log(`Upserted ${sessions.length} sessions; table now has ${count}.`);
  console.log(`Bookable (seat_limit 30): ${bookable.join(", ")}`);
}

main(envResult.data).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

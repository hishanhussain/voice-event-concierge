/**
 * Removes the one booking the demo recording made, so the workshop gets its
 * seat back.
 *
 *   npx tsx scripts/demo/cleanup-booking.ts <BOOKING_CODE>
 *
 * Deletes exactly one row from `bookings`, matched by its 6-character code,
 * and refuses if the code matches no row. Reads SUPABASE_URL and
 * SUPABASE_SERVICE_ROLE_KEY from .env.local.
 */
import { createClient } from "@supabase/supabase-js";

const code = (process.argv[2] ?? "").trim().toUpperCase();
if (!/^[A-Z0-9]{6}$/.test(code)) {
  console.error("Usage: npx tsx scripts/demo/cleanup-booking.ts <6-character booking code>");
  process.exit(1);
}

try {
  process.loadEnvFile(".env.local");
} catch {
  // No .env.local: use variables already set in the shell.
}
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local first.");
  process.exit(1);
}

async function main(supabaseUrl: string, serviceKey: string) {
  const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const found = await db.from("bookings").select("id, session_id, booking_code, created_at").eq("booking_code", code);
  if (found.error) throw new Error(found.error.message);
  if (found.data.length !== 1) throw new Error(`expected 1 booking with code ${code}, found ${found.data.length}; nothing deleted`);
  const row = found.data[0];
  const del = await db.from("bookings").delete().eq("id", row.id);
  if (del.error) throw new Error(del.error.message);
  console.log(`Deleted booking ${row.booking_code} for ${row.session_id} (made ${row.created_at}).`);
}

main(url, key).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

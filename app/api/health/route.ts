import "server-only";
import { connection } from "next/server";

// Used by the keep-alive job. connection() makes this run per request instead
// of being prerendered at build time (Cache Components is on).
export async function GET() {
  await connection();
  return Response.json({ ok: true });
}

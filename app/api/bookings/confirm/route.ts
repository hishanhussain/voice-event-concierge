import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { ConfirmErrorCode } from "@/lib/booking";
import { checkRateLimit } from "@/lib/ratelimit";
import { getSupabase } from "@/lib/supabase";

/**
 * POST /api/bookings/confirm  { proposal_id }
 *
 * The ONLY place a booking is written (CLAUDE.md). The kiosk calls it when the
 * visitor taps Confirm on a booking card; the model has no way to reach it.
 * All the checks run inside the confirm_booking SQL function, in one
 * transaction: the proposal exists, is pending and unexpired, the session takes
 * bookings and has a seat left. Then it inserts the booking and returns its code.
 *
 *   200 { booking_code }
 *   4xx/5xx { error, code }   code is one of CONFIRM_ERROR_CODES (lib/booking.ts);
 *                             the screen shows its own sentence for each, in the
 *                             visitor's language. `error` is for developers.
 */

const MAX_BODY_BYTES = 1_000;

const bodySchema = z.object({ proposal_id: z.uuid("proposal_id must be a UUID") });

function fail(status: number, code: ConfirmErrorCode, error: string): Response {
  return Response.json({ error, code }, { status });
}

/** confirm_booking raises these messages (0002_functions.sql). */
const SQL_ERRORS: Record<string, { status: number; code: ConfirmErrorCode; error: string }> = {
  proposal_not_found: { status: 404, code: "not_found", error: "No booking proposal with this id." },
  proposal_expired: { status: 410, code: "expired", error: "The booking proposal has expired." },
  session_not_bookable: { status: 422, code: "not_needed", error: "This session does not take bookings." },
  session_full: { status: 409, code: "full", error: "The session is full." },
};

export async function POST(request: Request): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail(413, "invalid", "body is too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail(400, "invalid", "body must be JSON");
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return fail(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }
  const proposalId = parsed.data.proposal_id;

  let supabase: SupabaseClient;
  try {
    supabase = getSupabase();
  } catch (err) {
    console.error(err);
    return fail(500, "failed", "database is not configured");
  }

  if (!(await checkRateLimit("bookings_confirm", request, supabase))) {
    return fail(429, "rate_limited", "too many requests, please wait a moment");
  }

  const { data, error } = await supabase.rpc("confirm_booking", { proposal_id: proposalId });
  if (!error && typeof data === "string") return Response.json({ booking_code: data });

  const message = error?.message ?? "confirm_booking returned no code";

  if (message === "proposal_not_pending") {
    // Confirmed already (a double tap, or "yes" said twice), or marked expired below.
    const { data: row } = await supabase
      .from("booking_proposals")
      .select("status")
      .eq("id", proposalId)
      .maybeSingle();
    const status = (row as { status?: string } | null)?.status;
    return status === "expired"
      ? fail(410, "expired", "The booking proposal has expired.")
      : fail(409, "already_confirmed", "This booking proposal was already confirmed.");
  }

  if (message === "proposal_expired") {
    // confirm_booking rolled back, so the row still says pending. Mark it, so the
    // table shows what happened. Failing to do so changes nothing for the visitor.
    const { error: updateError } = await supabase
      .from("booking_proposals")
      .update({ status: "expired" })
      .eq("id", proposalId)
      .eq("status", "pending");
    if (updateError) console.error("marking proposal expired failed:", updateError.message);
  }

  const known = SQL_ERRORS[message];
  if (known) return fail(known.status, known.code, known.error);

  console.error("/api/bookings/confirm failed:", message);
  return fail(500, "failed", "the booking could not be saved");
}

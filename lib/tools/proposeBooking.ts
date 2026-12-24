import "server-only";
import { z } from "zod";
import { PROPOSAL_TTL_SECONDS, SESSION_ID, type BookingSession } from "@/lib/booking";
import { spokenTime } from "@/lib/llm/prompts";
import { loadSpeakers } from "@/lib/tools/data";
import { sessionSource, type SessionRecord } from "@/lib/tools/findSessions";
import { ToolError, type ToolContext, type ToolDefinition, type ToolResult } from "@/lib/tools/types";

/**
 * propose_booking: the only booking tool the model has, and it cannot book.
 *
 * It reads the session, counts its confirmed bookings and, when the session
 * takes bookings and has a seat left, inserts one `booking_proposals` row
 * (pending, expires in 2 minutes by the column default). That is its only
 * write. It never touches `bookings` and never calls confirm_booking: a seat is
 * booked only by /api/bookings/confirm, after the visitor taps Confirm.
 */

/** "d2-8", " D2-08 " -> "D2-08". Anything else is left for the schema to reject. */
export function normalizeSessionId(raw: string): string {
  const m = /^\s*d\s*(\d+)\s*-\s*(\d{1,2})\s*$/i.exec(raw);
  return m ? `D${Number(m[1])}-${m[2].padStart(2, "0")}` : raw.trim();
}

export const proposeBookingSchema = z.object({
  session_id: z
    .string()
    .max(20)
    .transform(normalizeSessionId)
    .refine((v) => SESSION_ID.test(v), { message: 'use a session id like "D2-08"' })
    .describe('The session id from the passages or find_sessions, e.g. "D2-08"'),
});

const SESSION_COLUMNS =
  "session_id, day, date, start_time, end_time, title, track, room, speaker_ids, description, seat_limit";

const hhmm = (t: string) => t.slice(0, 5);

function toBookingSession(s: SessionRecord): BookingSession {
  return {
    session_id: s.session_id,
    title: s.title,
    day: s.day,
    date: s.date,
    start_time: hhmm(s.start_time),
    end_time: hhmm(s.end_time),
    room: s.room,
  };
}

async function loadSession(id: string, ctx: ToolContext): Promise<SessionRecord | null> {
  let query = ctx.supabase().from("sessions").select(SESSION_COLUMNS).eq("session_id", id);
  if (ctx.signal) query = query.abortSignal(ctx.signal);
  const { data, error } = await query.maybeSingle();
  if (error) throw new ToolError(`sessions query failed: ${error.message}`, { cause: error });
  return (data as SessionRecord | null) ?? null;
}

async function countBookings(id: string, ctx: ToolContext): Promise<number> {
  let query = ctx.supabase().from("bookings").select("id", { count: "exact", head: true }).eq("session_id", id);
  if (ctx.signal) query = query.abortSignal(ctx.signal);
  const { count, error } = await query;
  if (error) throw new ToolError(`bookings count failed: ${error.message}`, { cause: error });
  return count ?? 0;
}

/** The one write: a pending proposal. Expiry comes from the column default (now() + 2 minutes). */
async function insertProposal(id: string, ctx: ToolContext) {
  let query = ctx
    .supabase()
    .from("booking_proposals")
    .insert({ session_id: id })
    .select("id, created_at, expires_at");
  if (ctx.signal) query = query.abortSignal(ctx.signal);
  const { data, error } = await query.single();
  if (error) throw new ToolError(`booking_proposals insert failed: ${error.message}`, { cause: error });
  return data as { id: string; created_at: string; expires_at: string };
}

/** Seconds the proposal is open, from the two database timestamps (no clock skew). */
function ttlSeconds(createdAt: string, expiresAt: string): number {
  const ms = Date.parse(expiresAt) - Date.parse(createdAt);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : PROPOSAL_TTL_SECONDS;
}

/**
 * What the model gets back for a proposal: the proposal id, session_id, title,
 * start and end time, room and expires_at, and nothing else. The time comes as
 * a ready-made spoken range in both languages: left to itself the model turned
 * 13:30 into "03:30 PM", and with only the start time it made up an end time
 * (checked by hand on 24 Dec 2026). What to say next is in the system prompt.
 */
export function compactProposal(
  proposalId: string,
  s: Pick<BookingSession, "session_id" | "title" | "start_time" | "end_time" | "room">,
  expiresAt: string,
): string {
  const range = (lang: "en" | "ar", word: string) =>
    `${spokenTime(s.start_time, lang)} ${word} ${spokenTime(s.end_time, lang)}`;
  return (
    `proposal_id: ${proposalId} | session_id: ${s.session_id} | title: ${s.title} | ` +
    `time: ${s.start_time}-${s.end_time}, say exactly "${range("en", "to")}" or "${range("ar", "إلى")}" | ` +
    `room: ${s.room} | expires_at: ${expiresAt}`
  );
}

export const proposeBooking: ToolDefinition<typeof proposeBookingSchema> = {
  name: "propose_booking",
  description:
    "Show a booking card for one session; it does NOT book (the visitor taps Confirm or says yes). " +
    "Only workshops take bookings; the result says if a session is full or needs no booking.",
  schema: proposeBookingSchema,
  async run(input, ctx): Promise<ToolResult> {
    const id = input.session_id;
    const session = await loadSession(id, ctx);
    if (!session) {
      return { sources: [], note: `There is no session ${id}. Use find_sessions to get the right session id.` };
    }
    const full = sessionSource(session, loadSpeakers());
    const info = toBookingSession(session);

    if (session.seat_limit === null) {
      return {
        sources: [{ ...full, modelContent: `session_id: ${id} | title: ${info.title} | takes no bookings` }],
        note: `${id} takes no bookings: no card was shown. Say so, without guessing who may attend.`,
        booking: { kind: "unavailable", info: { ...info, reason: "not_needed" } },
      };
    }

    const taken = await countBookings(id, ctx);
    const seatsLeft = Math.max(0, session.seat_limit - taken);
    if (seatsLeft === 0) {
      return {
        sources: [{ ...full, modelContent: `session_id: ${id} | title: ${info.title} | full` }],
        note: `${id} is full: no card was shown. Say it is full.`,
        booking: { kind: "unavailable", info: { ...info, reason: "full" } },
      };
    }

    const proposal = await insertProposal(id, ctx);
    return {
      sources: [{ ...full, modelContent: compactProposal(proposal.id, info, proposal.expires_at) }],
      note: "Booking card shown. Nothing is booked yet: never say the seat is booked, reserved or confirmed. Ask the visitor to tap Confirm or say yes within 2 minutes.",
      booking: {
        kind: "proposal",
        proposal: {
          ...info,
          proposal_id: proposal.id,
          seat_limit: session.seat_limit,
          seats_left: seatsLeft,
          expires_in_s: ttlSeconds(proposal.created_at, proposal.expires_at),
        },
      },
    };
  },
};

/**
 * Booking types and helpers shared by the server (propose_booking, the chat
 * route, the confirm route) and the kiosk screen. No server imports: this runs
 * in the browser and in Vitest.
 *
 * Booking is two-step (CLAUDE.md). The model can only call propose_booking,
 * which saves a pending proposal; the booking itself is written only by
 * /api/bookings/confirm after the visitor taps Confirm (or, from M10, says yes).
 */
import { z } from "zod";
import type { Lang } from "@/lib/lang";

/** How long a proposal stays open. Matches the booking_proposals.expires_at default. */
export const PROPOSAL_TTL_SECONDS = 120;

/** Session ids look like D1-09 (sessions.session_id check in 0001_init.sql). */
export const SESSION_ID = /^D[0-9]+-[0-9]{2}$/;

/** A booking code: 6 chars without look-alikes (bookings.booking_code check). */
export const BOOKING_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

/** What the screen needs to show one session on a booking card. */
export const bookingSessionSchema = z.object({
  session_id: z.string(),
  title: z.string(),
  day: z.number().int(),
  /** YYYY-MM-DD, event-local date. */
  date: z.string(),
  /** HH:MM, 24-hour, Gulf Standard Time. */
  start_time: z.string(),
  end_time: z.string(),
  room: z.string(),
});
export type BookingSession = z.infer<typeof bookingSessionSchema>;

/** The `booking_proposal` chat event: a pending proposal waiting for the visitor. */
export const bookingProposalSchema = bookingSessionSchema.extend({
  proposal_id: z.uuid(),
  seat_limit: z.number().int().positive(),
  seats_left: z.number().int().nonnegative(),
  /** Seconds until the proposal expires, measured on the server, so kiosk clock skew does not matter. */
  expires_in_s: z.number().nonnegative(),
});
export type BookingProposal = z.infer<typeof bookingProposalSchema>;

/** Why propose_booking made no proposal for a session that exists. */
export const UNAVAILABLE_REASONS = ["full", "not_needed"] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/** The `booking_unavailable` chat event: the session is full or needs no booking. */
export const bookingUnavailableSchema = bookingSessionSchema.extend({
  reason: z.enum(UNAVAILABLE_REASONS),
});
export type BookingUnavailable = z.infer<typeof bookingUnavailableSchema>;

/**
 * Error codes from /api/bookings/confirm. The route maps confirm_booking's
 * exceptions onto these; the screen turns each into a sentence in the
 * visitor's language (BOOKING_TEXT).
 */
export const CONFIRM_ERROR_CODES = [
  "invalid",
  "rate_limited",
  "not_found",
  "expired",
  "already_confirmed",
  "full",
  "not_needed",
  "failed",
] as const;
export type ConfirmErrorCode = (typeof CONFIRM_ERROR_CODES)[number];

export const confirmSuccessSchema = z.object({
  booking_code: z.string().regex(BOOKING_CODE),
});
export type ConfirmSuccess = z.infer<typeof confirmSuccessSchema>;

export const confirmErrorSchema = z.object({
  error: z.string(),
  code: z.enum(CONFIRM_ERROR_CODES),
});

/** "15:30" -> "03:30 PM" in English, "03:30 م" in Arabic, like the spoken answers. */
export function formatTime12(hhmm: string, lang: Lang): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm);
  if (!m) return hhmm;
  const h = Number(m[1]);
  const pm = h >= 12;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const suffix = lang === "ar" ? (pm ? "م" : "ص") : pm ? "PM" : "AM";
  return `${String(h12).padStart(2, "0")}:${m[2]} ${suffix}`;
}

/** "2027-03-18" -> "Thursday 18 March" / "الخميس 18 مارس" (Western digits, as on the rest of the screen). */
export function formatSessionDate(date: string, lang: Lang): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  const locale = lang === "ar" ? "ar-AE-u-nu-latn" : "en-GB";
  return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(d);
}

/** Whole seconds left before a deadline (ms since epoch), never negative. */
export function secondsLeft(deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

/** "1:05" for the countdown on the card. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * What the QR code on a confirmed booking encodes: the event, the code and the
 * session. Nothing personal (there is nothing personal to put in it).
 */
export function bookingQrPayload(code: string, sessionId: string): string {
  return `DTS2027|BOOKING|${code}|${sessionId}`;
}

/** Confirm errors worth another tap on the same card; the rest end the card. */
export const RETRYABLE_CONFIRM_ERRORS: readonly ConfirmErrorCode[] = ["rate_limited", "failed"];

/** A booking card as the kiosk tracks it, one per answer at most. */
export type BookingCardState =
  | { kind: "unavailable"; info: BookingUnavailable }
  | {
      kind: "proposal";
      proposal: BookingProposal;
      /** When the offer ends, in kiosk time (Date.now() + expires_in_s when it arrived). */
      deadline: number;
      status: "pending" | "confirming" | "confirmed" | "cancelled" | "error";
      code?: string;
      error?: ConfirmErrorCode;
    };

/**
 * True while the card's state allows a confirm (by touch now, by a spoken "yes"
 * from M10). Expiry on screen turns the card into error "expired", so this is
 * also false once the countdown has run out.
 */
export function isConfirmable(card: BookingCardState | undefined): boolean {
  if (card?.kind !== "proposal") return false;
  return card.status === "pending" || (card.status === "error" && RETRYABLE_CONFIRM_ERRORS.includes(card.error ?? "failed"));
}

/** isConfirmable, and the countdown has not reached zero yet. */
export function canConfirm(card: BookingCardState | undefined, nowMs: number): boolean {
  return card?.kind === "proposal" && secondsLeft(card.deadline, nowMs) > 0 && isConfirmable(card);
}

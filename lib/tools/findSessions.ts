import "server-only";
import { z } from "zod";
import { loadSpeakers, type Speaker } from "@/lib/tools/data";
import { hasWord, keywords, matchesAllWords, parseTime, words } from "@/lib/tools/match";
import { ToolError, type ToolContext, type ToolDefinition, type ToolResult, type ToolSource } from "@/lib/tools/types";

/**
 * Most sessions one call returns to the model; a full day is 12. Kept small so
 * a tool answer stays inside Groq's free 8,000 tokens a minute; the result's
 * note says how many more matched.
 */
export const MAX_SESSIONS = 5;

/**
 * The note for a list cut at MAX_SESSIONS: the next session's day and start
 * time, for a second call that fetches the rest.
 */
export function moreNote(sessions: SessionRecord[], shownCount: number, day: number | undefined): string {
  const head = `Showing the first ${shownCount} of ${sessions.length} matching sessions.`;
  const next = sessions[shownCount];
  if (!next) return head;
  // Sessions come in day, then time order: the next one's day and start time
  // reach the rest (after is inclusive, so nothing is skipped).
  const dayPart = day === undefined ? `, day ${next.day}` : "";
  return `${head} If the visitor asked for all of them, call find_sessions again with the same filters${dayPart} and after "${hhmm(next.start_time)}" for the rest.`;
}

const time = z
  .string()
  .max(20)
  .refine((v) => parseTime(v) !== null, { message: 'use a 24-hour time like "14:00"' });

export const findSessionsSchema = z.object({
  day: z.coerce
    .number()
    .int()
    .min(1)
    .max(2)
    .optional()
    .describe("1 = Wednesday 17 March 2027, 2 = Thursday 18 March 2027"),
  after: time.optional().describe('Only sessions starting at or after this time, 24-hour "HH:MM" (2 PM = "14:00")'),
  before: time.optional().describe('Only sessions starting before this time, 24-hour "HH:MM"'),
  track: z
    .string()
    .max(100)
    .optional()
    .describe("Track name or part of it: General, AI & Data, Smart Cities, Retail & Hospitality Tech, Workshops, Startups"),
  room: z
    .string()
    .max(100)
    .optional()
    .describe("Room or stage: Main Stage, Room 1, Room 2, Workshop Room, Startup Stage, Food Court"),
  speaker: z.string().max(100).optional().describe('Speaker name, part of a name, company or id, e.g. "Layla" or "S01"'),
  query: z
    .string()
    .max(200)
    .optional()
    .describe("English keywords to look for in session titles and descriptions, e.g. \"robots\" or \"chatbot\""),
});

export type FindSessionsInput = z.infer<typeof findSessionsSchema>;

/** A `sessions` row as supabase-js returns it (time columns come back as "HH:MM:SS"). */
export type SessionRecord = {
  session_id: string;
  day: number;
  date: string;
  start_time: string;
  end_time: string;
  title: string;
  track: string;
  room: string;
  speaker_ids: string[];
  description: string;
  seat_limit: number | null;
};

const hhmm = (t: string) => t.slice(0, 5);

/** The speaker ids a speaker filter refers to: an id like "S01", or name or company words. */
export function matchSpeakers(query: string, speakers: Speaker[]): string[] {
  const id = /^s(\d{1,2})$/i.exec(query.trim());
  if (id) {
    const wanted = `S${id[1].padStart(2, "0")}`;
    return speakers.filter((s) => s.speaker_id === wanted).map((s) => s.speaker_id);
  }
  return speakers
    .filter((s) => matchesAllWords(query, `${s.name} ${s.role}`))
    .map((s) => s.speaker_id);
}

export type FilterOutcome = { sessions: SessionRecord[]; note?: string };

/**
 * Applies every filter of find_sessions to the rows. All filters combine with
 * AND. Results come in time order; with `query`, best keyword match first.
 */
export function filterSessions(
  rows: SessionRecord[],
  input: FindSessionsInput,
  speakers: Speaker[],
): FilterOutcome {
  let out = [...rows];

  if (input.day !== undefined) out = out.filter((s) => s.day === input.day);

  const after = input.after === undefined ? null : parseTime(input.after);
  if (after) out = out.filter((s) => hhmm(s.start_time) >= after);
  const before = input.before === undefined ? null : parseTime(input.before);
  if (before) out = out.filter((s) => hhmm(s.start_time) < before);

  if (input.track) {
    const track = input.track;
    out = out.filter((s) => matchesAllWords(track, s.track));
  }
  if (input.room) {
    const room = input.room;
    out = out.filter((s) => matchesAllWords(room, s.room));
  }

  if (input.speaker) {
    const ids = matchSpeakers(input.speaker, speakers);
    if (ids.length === 0) return { sessions: [], note: `No speaker matches "${input.speaker}".` };
    out = out.filter((s) => s.speaker_ids.some((id) => ids.includes(id)));
  }

  out.sort((a, b) => a.day - b.day || hhmm(a.start_time).localeCompare(hhmm(b.start_time)) || a.session_id.localeCompare(b.session_id));

  if (input.query) {
    const terms = keywords(input.query);
    if (terms.length > 0) {
      const scored = out
        .map((s) => {
          const names = s.speaker_ids.map((id) => speakers.find((p) => p.speaker_id === id)?.name ?? "");
          const hay = words(`${s.title} ${s.description} ${s.track} ${names.join(" ")}`);
          return { s, score: terms.filter((t) => hasWord(hay, t)).length };
        })
        .filter((x) => x.score > 0);
      // Stable sort keeps time order among equal scores.
      scored.sort((a, b) => b.score - a.score);
      out = scored.map((x) => x.s);
    }
  }

  return { sessions: out };
}

const LONG_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const SHORT_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** One session as a source, in the same shape as the agenda.csv chunks from ingest. */
export function sessionSource(s: SessionRecord, speakers: Speaker[]): ToolSource {
  const date = new Date(`${s.date}T00:00:00Z`);
  const start = hhmm(s.start_time);
  const end = hhmm(s.end_time);
  const people = s.speaker_ids.map((id) => {
    const p = speakers.find((x) => x.speaker_id === id);
    return p ? `${p.name} (${p.role})` : id;
  });
  const lines = [
    `Session ${s.session_id} · ${s.room} · ${SHORT_DATE.format(date)} ${start}-${end}`,
    s.title,
    `Day ${s.day}, ${LONG_DATE.format(date)}, ${start} to ${end} (Gulf Standard Time). Track: ${s.track}. Room: ${s.room}.`,
  ];
  if (people.length > 0) lines.push(`${people.length === 1 ? "Speaker" : "Speakers"}: ${people.join("; ")}.`);
  if (s.description.trim()) lines.push(s.description.trim());
  lines.push(s.seat_limit === null ? "Booking: not needed." : `Booking: registration required, ${s.seat_limit} seats.`);
  return { file: "agenda.csv", ref: s.session_id, content: lines.join("\n") };
}

/**
 * One session as the model sees it: session_id, title, day, start and end
 * time, room and seats left, nothing else (no description, no speaker bios).
 * `seatsLeft` is null for a session that takes no bookings.
 */
export function compactSession(s: SessionRecord, seatsLeft: number | null): string {
  const date = SHORT_DATE.format(new Date(`${s.date}T00:00:00Z`));
  const seats = s.seat_limit === null ? "no booking needed" : `${seatsLeft ?? "?"} of ${s.seat_limit} seats left`;
  return `${s.session_id} | ${s.title} | day ${s.day} (${date}) | ${hhmm(s.start_time)}-${hhmm(s.end_time)} | ${s.room} | ${seats}`;
}

/** Seats left per bookable session among `sessions`, from one count of `bookings`. */
async function seatsLeft(sessions: SessionRecord[], ctx: ToolContext): Promise<Map<string, number>> {
  const bookable = sessions.filter((s) => s.seat_limit !== null);
  const out = new Map<string, number>();
  if (bookable.length === 0) return out;
  let query = ctx
    .supabase()
    .from("bookings")
    .select("session_id")
    .in(
      "session_id",
      bookable.map((s) => s.session_id),
    );
  if (ctx.signal) query = query.abortSignal(ctx.signal);
  const { data, error } = await query;
  if (error) throw new ToolError(`bookings count failed: ${error.message}`, { cause: error });
  const taken = new Map<string, number>();
  for (const row of (data ?? []) as { session_id: string }[]) taken.set(row.session_id, (taken.get(row.session_id) ?? 0) + 1);
  for (const s of bookable) out.set(s.session_id, Math.max(0, (s.seat_limit ?? 0) - (taken.get(s.session_id) ?? 0)));
  return out;
}

export const findSessions: ToolDefinition<typeof findSessionsSchema> = {
  name: "find_sessions",
  description:
    "Look up agenda sessions by day, time, track, room, speaker or keywords. Always use it to list " +
    "sessions: the search passages hold only a few. Filters are optional and combine with AND. " +
    "Returns up to 5 sessions in time order, each a numbered passage to cite.",
  schema: findSessionsSchema,
  async run(input, ctx): Promise<ToolResult> {
    let query = ctx.supabase()
      .from("sessions")
      .select("session_id, day, date, start_time, end_time, title, track, room, speaker_ids, description, seat_limit")
      .order("day")
      .order("start_time");
    // Day is pushed down to SQL; the rest is matched in filterSessions (25 rows at most).
    if (input.day !== undefined) query = query.eq("day", input.day);
    if (ctx.signal) query = query.abortSignal(ctx.signal);
    const { data, error } = await query;
    if (error) throw new ToolError(`sessions query failed: ${error.message}`, { cause: error });

    const speakers = loadSpeakers();
    const { sessions, note } = filterSessions((data ?? []) as SessionRecord[], input, speakers);
    if (sessions.length === 0) return { sources: [], note: note ?? "No sessions match these filters." };
    const shown = sessions.slice(0, MAX_SESSIONS);
    const seats = await seatsLeft(shown, ctx);
    return {
      sources: shown.map((s) => ({
        ...sessionSource(s, speakers),
        modelContent: compactSession(s, seats.get(s.session_id) ?? null),
      })),
      note: sessions.length > shown.length ? moreNote(sessions, shown.length, input.day) : undefined,
    };
  },
};

import { z } from "zod";

/** Sessions that take bookings, with their seat count (PLAN.md M2). Everything else is null. */
export const SEAT_LIMITS: Readonly<Record<string, number>> = {
  "D1-09": 30,
  "D2-08": 30,
};

const EXPECTED_HEADER = [
  "session_id",
  "day",
  "date",
  "start",
  "end",
  "title",
  "track",
  "room",
  "speaker_ids",
  "description",
] as const;

const time = z.string().regex(/^\d{2}:\d{2}$/, "expected HH:MM");

const rowSchema = z.object({
  session_id: z.string().regex(/^D\d+-\d{2}$/, "expected an id like D1-09"),
  day: z.coerce.number().int().min(1),
  date: z.iso.date(),
  start: time,
  end: time,
  title: z.string().min(1),
  track: z.string().min(1),
  room: z.string().min(1),
  speaker_ids: z.string(),
  description: z.string(),
});

/** One row of the `sessions` table. */
export type SessionRow = {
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

/** Splits CSV text into rows of fields. Handles quoted fields, "" escapes and CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error("CSV ends inside a quoted field");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // Drop blank lines.
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

/** Parses data/agenda.csv into rows for the `sessions` table. Throws on any bad row. */
export function parseAgenda(csvText: string): SessionRow[] {
  const [header, ...lines] = parseCsv(csvText.replace(/^﻿/, ""));
  if (!header || header.join(",") !== EXPECTED_HEADER.join(",")) {
    throw new Error(`agenda.csv header should be: ${EXPECTED_HEADER.join(",")}`);
  }

  const sessions = lines.map((fields, index) => {
    const lineNo = index + 2;
    if (fields.length !== EXPECTED_HEADER.length) {
      throw new Error(
        `agenda.csv line ${lineNo}: expected ${EXPECTED_HEADER.length} fields, got ${fields.length}`,
      );
    }
    const raw = Object.fromEntries(EXPECTED_HEADER.map((name, i) => [name, fields[i].trim()]));
    const parsed = rowSchema.safeParse(raw);
    if (!parsed.success) {
      const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
      throw new Error(`agenda.csv line ${lineNo}: ${problems.join("; ")}`);
    }
    const r = parsed.data;
    return {
      session_id: r.session_id,
      day: r.day,
      date: r.date,
      start_time: r.start,
      end_time: r.end,
      title: r.title,
      track: r.track,
      room: r.room,
      speaker_ids: r.speaker_ids
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean),
      description: r.description,
      seat_limit: SEAT_LIMITS[r.session_id] ?? null,
    } satisfies SessionRow;
  });

  const ids = new Set(sessions.map((s) => s.session_id));
  if (ids.size !== sessions.length) throw new Error("agenda.csv has duplicate session ids");
  for (const id of Object.keys(SEAT_LIMITS)) {
    if (!ids.has(id)) throw new Error(`agenda.csv is missing bookable session ${id}`);
  }
  return sessions;
}

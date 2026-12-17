import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCsv } from "@/lib/csv";
import { parseAgenda } from "@/scripts/agenda";

/**
 * Read-only access to files in data/ for the tools, each read once per server
 * instance. next.config.ts lists these files in outputFileTracingIncludes so
 * they are deployed with /api/chat.
 */

const cache = new Map<string, string>();

function readDataFile(name: string): string {
  let text = cache.get(name);
  if (text === undefined) {
    text = readFileSync(join(process.cwd(), "data", name), "utf8").replace(/^\uFEFF/, "");
    cache.set(name, text);
  }
  return text;
}

export type Exhibitor = {
  exhibitor_id: string;
  name: string;
  category: string;
  hall: string;
  booth: string;
  description: string;
};

const EXHIBITOR_HEADER = ["exhibitor_id", "name", "category", "hall", "booth", "description"] as const;

export function parseExhibitors(csvText: string): Exhibitor[] {
  const [header, ...rows] = parseCsv(csvText.replace(/^\uFEFF/, ""));
  if (!header || header.map((h) => h.trim()).join(",") !== EXHIBITOR_HEADER.join(",")) {
    throw new Error(`exhibitors.csv header should be: ${EXHIBITOR_HEADER.join(",")}`);
  }
  return rows.map((fields, i) => {
    if (fields.length !== EXHIBITOR_HEADER.length) {
      throw new Error(`exhibitors.csv line ${i + 2}: expected ${EXHIBITOR_HEADER.length} fields`);
    }
    const [exhibitor_id, name, category, hall, booth, description] = fields.map((f) => f.trim());
    return { exhibitor_id, name, category, hall, booth, description };
  });
}

let exhibitors: Exhibitor[] | undefined;
export function loadExhibitors(): Exhibitor[] {
  exhibitors ??= parseExhibitors(readDataFile("exhibitors.csv"));
  return exhibitors;
}

export type Speaker = {
  speaker_id: string;
  name: string;
  /** Job title and company, e.g. "Head of Applied AI, Qamar Analytics". */
  role: string;
};

/** "## S01 · Layla Haddad" then a bio whose first sentence is the role (as ingest/chunkers.py reads it). */
export function parseSpeakers(markdown: string): Speaker[] {
  const out: Speaker[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^## (S\d+)\s*·\s*(.+)$/.exec(lines[i]);
    if (!m) continue;
    const bio = lines.slice(i + 1).find((l) => l.trim() !== "") ?? "";
    const role = /^(.+?)\.(?:\s|$)/.exec(bio.trim())?.[1] ?? "";
    out.push({ speaker_id: m[1], name: m[2].trim(), role });
  }
  return out;
}

let speakers: Speaker[] | undefined;
export function loadSpeakers(): Speaker[] {
  speakers ??= parseSpeakers(readDataFile("speakers.md"));
  return speakers;
}

/** A session that takes bookings (it has a seat limit). */
export type BookableSession = {
  session_id: string;
  title: string;
  date: string;
  start_time: string;
  end_time: string;
};

let bookable: BookableSession[] | undefined;
/**
 * The sessions that take bookings (the two workshops), from data/agenda.csv and
 * SEAT_LIMITS, the same source the `sessions` table was seeded from. The system
 * prompt lists them so the model knows every choice without a tool call.
 */
export function loadBookableSessions(): BookableSession[] {
  bookable ??= parseAgenda(readDataFile("agenda.csv"))
    .filter((s) => s.seat_limit !== null)
    .map(({ session_id, title, date, start_time, end_time }) => ({ session_id, title, date, start_time, end_time }));
  return bookable;
}

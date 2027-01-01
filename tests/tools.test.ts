import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseAgenda } from "@/scripts/agenda";
import { loadBookableSessions, parseExhibitors, parseSpeakers } from "@/lib/tools/data";
import { buildSystemPrompt, spokenTime } from "@/lib/llm/prompts";
import {
  filterExhibitors,
  findExhibitor,
  normalizeBooth,
  runFindExhibitor,
  MAX_EXHIBITORS,
} from "@/lib/tools/findExhibitor";
import {
  filterSessions,
  findSessions,
  matchSpeakers,
  moreNote,
  sessionSource,
  type SessionRecord,
} from "@/lib/tools/findSessions";
import {
  clearVenueCache,
  getDirections,
  matchExhibitor,
  matchPlaces,
  pickDirections,
  MAX_DIRECTION_SOURCES,
  type VenueChunk,
} from "@/lib/tools/getDirections";
import { MAX_TOOL_ROUNDS, runToolCall, TOOL_SPECS, TOOLS } from "@/lib/tools";
import { keywords, matchesAllWords, normalize, parseTime } from "@/lib/tools/match";
import type { ToolContext } from "@/lib/tools/types";

const read = (name: string) => readFileSync(join(process.cwd(), "data", name), "utf8");

/** The agenda as the sessions table returns it: times come back as HH:MM:SS. */
const SESSIONS: SessionRecord[] = parseAgenda(read("agenda.csv")).map((s) => ({
  ...s,
  start_time: `${s.start_time}:00`,
  end_time: `${s.end_time}:00`,
}));
const SPEAKERS = parseSpeakers(read("speakers.md"));
const EXHIBITORS = parseExhibitors(read("exhibitors.csv"));

/** The venue-guide chunks as ingest stored them (checked against Supabase on 16 Dec 2026). */
const VENUE: VenueChunk[] = [
  { source_ref: "page 1: Getting there", content: "Venue guide · page 1 · Getting there\nMetro: Dunebridge station is a 5-minute walk from Entrance 2. A free shuttle bus runs from the station to Entrance 1 every 15 minutes.\nTaxi and ride-hailing: the drop-off and pickup point is in front of Entrance 1.\nCar: park in the P1 multi-storey car park next to Entrance 1." },
  { source_ref: "page 1: Entrances", content: "Venue guide · page 1 · Entrances\nEntrance 1 (main entrance, Hall A side): Registration Desk, Help Desk and lost property, free cloakroom and the first aid room are all in the lobby.\nEntrance 2 (Hall B side, nearest the metro): leads straight into Hall B. The men's and women's prayer rooms, with ablution areas, are on the ground floor just inside." },
  { source_ref: "page 1: Opening hours", content: "Venue guide · page 1 · Opening hours\n17 March: doors 08:00 to 19:00." },
  { source_ref: "page 1: Moving between halls", content: "Venue guide · page 1 · Moving between halls\nHall A and Hall B are joined by a covered bridge on the ground floor. Lifts in both halls serve every floor, and the whole venue is step-free." },
  { source_ref: "page 2: Rooms and spaces", content: "Venue guide · page 2 · Rooms and spaces\nMain Stage: Where: Hall A, ground floor.\nWorkshop Room: Where: Hall A mezzanine. Capacity: 30 seats.\nFood Court: Where: Hall B, ground floor.\nTerrace: Where: Roof of Hall B, lifts next to the Food Court." },
  { source_ref: "page 2: Exhibition booths", content: "Venue guide · page 2 · Exhibition booths\nHall A: booths A01 to A10 line the main aisle between Entrance 1 and the Main Stage.\nHall B: booths B01 to B10 run from the bridge towards Entrance 2. Startup Alley, booths SA01 to SA05, sits beside the Startup Stage." },
  { source_ref: "page 2: Safety", content: "Venue guide · page 2 · Safety\nIn an emergency, follow the green exit signs. The assembly point is level 0 of the P1 car park. The first aid room is next to the Help Desk in the Entrance 1 lobby." },
];

const ids = (rows: { session_id: string }[]) => rows.map((r) => r.session_id);
const find = (input: Parameters<typeof filterSessions>[1]) => ids(filterSessions(SESSIONS, input, SPEAKERS).sessions);
const booths = (input: Parameters<typeof filterExhibitors>[1]) => filterExhibitors(EXHIBITORS, input).map((e) => e.booth);
const sections = (to: string) => pickDirections(to, VENUE, EXHIBITORS).sources.map((s) => s.ref);

// ---------------------------------------------------------------------------

describe("match helpers", () => {
  it.each([
    ["14:00", "14:00"],
    ["14", "14:00"],
    ["9:45", "09:45"],
    ["9.45", "09:45"],
    ["2 PM", "14:00"],
    ["2:30pm", "14:30"],
    ["2 p.m.", "14:00"],
    ["12 pm", "12:00"],
    ["12 am", "00:00"],
    ["15:30:00", "15:30"],
    ["٣ م", "15:00"],
    ["٩ ص", "09:00"],
  ])("parseTime(%j) is %s", (text, expected) => {
    expect(parseTime(text)).toBe(expected);
  });

  it.each(["", "noon", "25:00", "13 pm", "10:75", "afternoon"])("parseTime(%j) is null", (text) => {
    expect(parseTime(text)).toBeNull();
  });

  it("normalizes case, accents, &, Arabic letter variants and digits", () => {
    expect(normalize("AI & Data")).toBe("ai and data");
    expect(normalize("Café")).toBe("cafe");
    expect(normalize("القاعة ٢")).toBe("القاعه 2");
    expect(normalize("أإآ")).toBe("ااا");
  });

  it("matches whole words and word starts, not letters inside words", () => {
    expect(matchesAllWords("AI", "AI & Data")).toBe(true);
    expect(matchesAllWords("AI", "Retail & Hospitality Tech")).toBe(false);
    expect(matchesAllWords("startup", "Startups")).toBe(true);
    expect(matchesAllWords("robots", "Robotics")).toBe(false);
    expect(matchesAllWords("robot", "Robotics")).toBe(true);
    expect(matchesAllWords("", "anything")).toBe(false);
  });

  it("drops stopwords from free-text queries", () => {
    expect(keywords("What sessions are about the robots?")).toEqual(["robots"]);
  });
});

// ---------------------------------------------------------------------------

describe("find_sessions: a list cut at 5", () => {
  it("with a day, points the model to the next start time for the rest (ar-05: day 2 from 10:45, 7 sessions)", () => {
    const matched = filterSessions(SESSIONS, { day: 2, after: "10:45" }, SPEAKERS).sessions;
    expect(matched.length).toBeGreaterThan(5);
    const note = moreNote(matched, 5, 2);
    expect(note).toMatch(/^Showing the first 5 of \d+ matching sessions\./);
    expect(note).toContain(`after "${matched[5]?.start_time.slice(0, 5)}"`);
    // The follow-up call finds the rest, the sixth included.
    const rest = filterSessions(SESSIONS, { day: 2, after: matched[5]?.start_time.slice(0, 5) }, SPEAKERS).sessions;
    expect(rest.map((s) => s.session_id)).toEqual(expect.arrayContaining(matched.slice(5).map((s) => s.session_id)));
  });

  it("across days, gives the next session's day too (en-10: AI & Data talks on both days)", () => {
    const matched = filterSessions(SESSIONS, { track: "AI & Data" }, SPEAKERS).sessions;
    expect(matched.length).toBeGreaterThan(5);
    const next = matched[5];
    expect(moreNote(matched, 5, undefined)).toContain(`day ${next?.day} and after "${next?.start_time.slice(0, 5)}"`);
    expect(moreNote(matched.slice(0, 5), 5, undefined)).toBe("Showing the first 5 of 5 matching sessions.");
  });
});

describe("find_sessions filters", () => {
  it("with no filters returns every session in time order", () => {
    const all = find({});
    expect(all).toHaveLength(SESSIONS.length);
    expect(all[0]).toBe("D1-01");
    expect(all.at(-1)).toBe("D2-10");
  });

  it("day", () => {
    expect(find({ day: 2 })).toEqual(ids(SESSIONS.filter((s) => s.day === 2)));
    expect(find({ day: 1 })).toHaveLength(12);
  });

  it("after: starting at or after the time", () => {
    expect(find({ day: 1, after: "15:30" })).toEqual(["D1-11", "D1-12"]);
    expect(find({ day: 1, after: "3:30 PM" })).toEqual(["D1-11", "D1-12"]);
  });

  it("before: starting before the time", () => {
    expect(find({ day: 2, before: "09:45" })).toEqual(["D2-01"]);
    expect(find({ day: 2, before: "9 am" })).toEqual([]);
  });

  it("after and before together give a window", () => {
    expect(find({ day: 1, after: "13:00", before: "14:30" })).toEqual(["D1-08", "D1-09"]);
  });

  it("track, by name or a word of it", () => {
    expect(find({ track: "Workshops" })).toEqual(["D1-09", "D2-08"]);
    expect(find({ track: "AI & Data", day: 2 })).toEqual(["D2-02", "D2-05"]);
    // "AI" must not match the "ai" inside "Retail".
    expect(find({ track: "AI" })).not.toContain("D1-05");
    expect(find({ track: "smart cities" })).toEqual(["D1-03", "D2-03"]);
  });

  it("room: Room 1 is not Room 2, and Main Stage matches 'Main Stage (Hall A)'", () => {
    expect(find({ room: "Room 2", day: 1 })).toEqual(["D1-03", "D1-05"]);
    expect(find({ room: "Main Stage", day: 2 })).toEqual(["D2-01", "D2-06", "D2-10"]);
    expect(find({ room: "workshop" })).toEqual(["D1-09", "D2-08"]);
  });

  it("speaker, by first name, full name, company or id", () => {
    expect(find({ speaker: "Layla" })).toEqual(["D1-06", "D1-08", "D2-08"]);
    expect(find({ speaker: "Layla Haddad" })).toEqual(["D1-06", "D1-08", "D2-08"]);
    expect(find({ speaker: "S09" })).toEqual(["D1-11"]);
    expect(find({ speaker: "s9" })).toEqual(["D1-11"]);
    expect(find({ speaker: "Wadi Ventures" })).toEqual(["D1-10", "D2-06", "D2-09"]);
  });

  it("speaker with no match says so instead of returning everything", () => {
    const out = filterSessions(SESSIONS, { speaker: "Nobody Atall" }, SPEAKERS);
    expect(out.sessions).toEqual([]);
    expect(out.note).toMatch(/No speaker matches/);
  });

  it("query, on title, description and speaker names, best match first", () => {
    expect(find({ query: "robots" })).toEqual(["D2-01", "D2-04"]);
    expect(find({ query: "chatbot retrieval" })[0]).toBe("D1-09");
    expect(find({ query: "chatbot" })).toEqual(["D1-02", "D1-09"]);
    expect(find({ query: "quantum" })).toEqual([]);
  });

  it("combines filters with AND: the M7 check 'AI sessions after 2 PM on day 1'", () => {
    expect(find({ day: 1, after: "14:00", track: "AI" })).toEqual(["D1-11"]);
    expect(find({ day: 1, after: "2 PM", track: "AI & Data" })).toEqual(["D1-11"]);
  });

  it("matchSpeakers resolves names and ids to speaker ids", () => {
    expect(matchSpeakers("Nadia", SPEAKERS)).toEqual(["S11"]);
    // "Al" is a whole word in two names, so both match.
    expect(matchSpeakers("Al", SPEAKERS)).toEqual(["S05", "S08"]);
    expect(matchSpeakers("Al Mansoori", SPEAKERS)).toEqual(["S08"]);
  });

  it("formats a session like the agenda chunks, with speaker and booking", () => {
    const d111 = SESSIONS.find((s) => s.session_id === "D1-11");
    const d209 = SESSIONS.find((s) => s.session_id === "D1-09");
    if (!d111 || !d209) throw new Error("fixture");
    const src = sessionSource(d111, SPEAKERS);
    expect(src.file).toBe("agenda.csv");
    expect(src.ref).toBe("D1-11");
    expect(src.content).toContain("Session D1-11 · Room 1 · 17 Mar 15:30-16:15");
    expect(src.content).toContain("Day 1, 17 March 2027, 15:30 to 16:15 (Gulf Standard Time). Track: AI & Data. Room: Room 1.");
    expect(src.content).toContain("Speaker: Sara Kowalski (Security Architect, Brightgate Systems).");
    expect(src.content).toContain("Booking: not needed.");
    expect(sessionSource(d209, SPEAKERS).content).toContain("Booking: registration required, 30 seats.");
  });

  it("run() queries the sessions table, pushes day down to SQL and formats the matches", async () => {
    const calls: [string, ...unknown[]][] = [];
    const builder = {
      select: (...a: unknown[]) => (calls.push(["select", ...a]), builder),
      order: (...a: unknown[]) => (calls.push(["order", ...a]), builder),
      eq: (...a: unknown[]) => (calls.push(["eq", ...a]), builder),
      abortSignal: () => builder,
      then: (resolve: (v: unknown) => void) => resolve({ data: SESSIONS.filter((s) => s.day === 1), error: null }),
    };
    const from = vi.fn(() => builder);
    const ctx: ToolContext = { supabase: () => ({ from }) as unknown as SupabaseClient };

    const result = await findSessions.run({ day: 1, after: "14:00", track: "AI" }, ctx);

    expect(from).toHaveBeenCalledWith("sessions");
    expect(calls).toContainEqual(["eq", "day", 1]);
    expect(result.sources.map((s) => s.ref)).toEqual(["D1-11"]);
  });

  it("run() turns a database error into a ToolError", async () => {
    const builder = {
      select: () => builder,
      order: () => builder,
      eq: () => builder,
      abortSignal: () => builder,
      then: (resolve: (v: unknown) => void) => resolve({ data: null, error: { message: "permission denied" } }),
    };
    const ctx: ToolContext = { supabase: () => ({ from: () => builder }) as unknown as SupabaseClient };
    await expect(findSessions.run({}, ctx)).rejects.toThrow(/sessions query failed: permission denied/);
  });
});

// ---------------------------------------------------------------------------

describe("find_exhibitor filters", () => {
  it("name: full, partial, any case, spacing ignored", () => {
    expect(booths({ name: "Lumen Displays" })).toEqual(["B04"]);
    expect(booths({ name: "lumen" })).toEqual(["B04"]);
    expect(booths({ name: "Kiosk Lab" })).toEqual(["A03"]);
    expect(booths({ name: "Nonexistent Corp" })).toEqual([]);
  });

  it("category", () => {
    expect(booths({ category: "Robotics" })).toEqual(["A04", "B08"]);
    expect(booths({ category: "AI" })).toEqual(["A01", "A08", "B07", "B10"]);
    expect(booths({ category: "security" })).toEqual(["A05", "A06"]);
    expect(booths({ category: "startup" })).toEqual(["SA01", "SA02", "SA03", "SA04", "SA05"]);
  });

  it("hall: by letter includes Startup Alley inside Hall B; 'Startup Alley' alone works too", () => {
    expect(booths({ hall: "Hall A" })).toHaveLength(10);
    expect(booths({ hall: "B" })).toHaveLength(15);
    expect(booths({ hall: "Startup Alley" })).toEqual(["SA01", "SA02", "SA03", "SA04", "SA05"]);
  });

  it("booth: code in any form", () => {
    expect(booths({ booth: "B04" })).toEqual(["B04"]);
    expect(booths({ booth: "b4" })).toEqual(["B04"]);
    expect(booths({ booth: "SA 02" })).toEqual(["SA02"]);
    expect(booths({ booth: "Z99" })).toEqual([]);
    expect(normalizeBooth("booth a10")).toBe("A10");
    expect(normalizeBooth("hello")).toBeNull();
  });

  it("combines filters with AND", () => {
    expect(booths({ category: "Smart Cities", hall: "Hall B" })).toEqual(["B05"]);
    expect(booths({ category: "Robotics", hall: "A" })).toEqual(["A04"]);
  });

  it("formats the M7 check 'Where is Lumen Displays?' as Hall B, booth B04", async () => {
    const result = runFindExhibitor({ name: "Lumen Displays" }, EXHIBITORS);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({ file: "exhibitors.csv", ref: "E14" });
    expect(result.sources[0]?.content).toContain("Lumen Displays (Hardware) is at booth B04 in Hall B.");
    // The run() path reads data/exhibitors.csv itself.
    const live = await findExhibitor.run({ name: "Lumen" }, { supabase: () => ({}) as SupabaseClient });
    expect(live.sources[0]?.ref).toBe("E14");
  });

  it("caps the list and says how many there were", () => {
    const result = runFindExhibitor({ hall: "B" }, EXHIBITORS);
    expect(result.sources).toHaveLength(MAX_EXHIBITORS);
    expect(result.note).toBe("Showing the first 10 of 15 matching exhibitors.");
  });

  it("says when nothing matches", () => {
    expect(runFindExhibitor({ name: "Nope" }, EXHIBITORS)).toEqual({
      sources: [],
      note: "No exhibitors match these filters.",
    });
  });
});

// ---------------------------------------------------------------------------

describe("get_directions", () => {
  it("the M7 check: Workshop Room gives Rooms and spaces, then the route sections", () => {
    expect(sections("Workshop Room")).toEqual(["page 2: Rooms and spaces", "page 1: Entrances", "page 1: Moving between halls"]);
  });

  it.each([
    ["prayer rooms", "page 1: Entrances"],
    ["the P1 car park", "page 1: Getting there"],
    ["metro station", "page 1: Getting there"],
    ["Help Desk", "page 1: Entrances"],
    ["assembly point", "page 2: Safety"],
    ["Startup Alley", "page 2: Exhibition booths"],
    ["Terrace", "page 2: Rooms and spaces"],
    ["lifts", "page 1: Moving between halls"],
  ])("%s → %s first", (to, first) => {
    expect(sections(to)[0]).toBe(first);
  });

  it.each([
    ["مصلى", "Prayer rooms"],
    ["غرفة الصلاة", "Prayer rooms"],
    ["موقف السيارات", "P1 car park"],
    ["ورشة العمل", "Workshop Room"],
    ["مكتب المساعدة", "Help Desk"],
  ])("Arabic %s matches %s", (to, place) => {
    expect(matchPlaces(to).map((p) => p.name)).toContain(place);
  });

  it("'Room 1' does not match Room 2", () => {
    expect(matchPlaces("Room 1").map((p) => p.name)).toEqual(["Room 1"]);
  });

  it("an exhibitor name or booth code adds the exhibitor and the booths section", () => {
    expect(matchExhibitor("Lumen Displays", EXHIBITORS)?.booth).toBe("B04");
    expect(matchExhibitor("booth SA03", EXHIBITORS)?.name).toBe("Tamr Labs");
    const out = pickDirections("Lumen Displays", VENUE, EXHIBITORS);
    expect(out.sources[0]).toMatchObject({ file: "exhibitors.csv", ref: "E14" });
    expect(out.sources[1]?.ref).toBe("page 2: Exhibition booths");
  });

  it("falls back to keyword overlap for places not in the catalogue", () => {
    expect(sections("covered bridge")[0]).toBe("page 1: Moving between halls");
  });

  it("says when the venue guide has nothing", () => {
    expect(pickDirections("the moon", VENUE, EXHIBITORS)).toEqual({
      sources: [],
      note: 'The venue guide has nothing about "the moon".',
    });
  });

  it("never returns more than the cap and no duplicates", () => {
    const refs = sections("from Entrance 1 to the Workshop Room, Food Court and Hall B");
    expect(refs.length).toBeLessThanOrEqual(MAX_DIRECTION_SOURCES);
    expect(new Set(refs).size).toBe(refs.length);
  });

  it("run() reads venue-guide chunks from Supabase once and caches them", async () => {
    clearVenueCache();
    const builder = {
      select: () => builder,
      eq: vi.fn(() => builder),
      order: () => builder,
      abortSignal: () => builder,
      then: (resolve: (v: unknown) => void) => resolve({ data: VENUE, error: null }),
    };
    const from = vi.fn(() => builder);
    const ctx: ToolContext = { supabase: () => ({ from }) as unknown as SupabaseClient };

    const first = await getDirections.run({ to: "Workshop Room" }, ctx);
    await getDirections.run({ to: "prayer rooms" }, ctx);

    expect(from).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith("chunks");
    expect(builder.eq).toHaveBeenCalledWith("source_file", "venue-guide.pdf");
    expect(first.sources[0]?.ref).toBe("page 2: Rooms and spaces");
    clearVenueCache();
  });
});

// ---------------------------------------------------------------------------

describe("tool registry", () => {
  const ctx: ToolContext = { supabase: () => ({}) as SupabaseClient };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("offers the three read-only tools and propose_booking, with JSON Schemas both providers accept", () => {
    expect(TOOLS.map((t) => t.name)).toEqual(["find_sessions", "find_exhibitor", "get_directions", "propose_booking"]);
    for (const spec of TOOL_SPECS) {
      expect(spec.parameters.type).toBe("object");
      expect(spec.parameters).not.toHaveProperty("$schema");
      expect(spec.description.length).toBeGreaterThan(40);
    }
    const sessions = TOOL_SPECS[0]?.parameters.properties as Record<string, { type: string }>;
    expect(Object.keys(sessions)).toEqual(["day", "after", "before", "track", "room", "speaker", "query"]);
    expect(sessions.day?.type).toBe("integer");
    expect(TOOL_SPECS[2]?.parameters.required).toEqual(["to"]);
    expect(MAX_TOOL_ROUNDS).toBe(3);
  });

  it("runs a valid call", async () => {
    const out = await runToolCall({ id: "c1", name: "find_exhibitor", input: { booth: "B04" } }, ctx);
    expect(out.ok && out.result.sources[0]?.ref).toBe("E14");
  });

  it("treats null and empty-string arguments as left out", async () => {
    const out = await runToolCall(
      { id: "c1", name: "find_exhibitor", input: { name: "Lumen", category: null, hall: "", booth: null } },
      ctx,
    );
    expect(out.ok && out.result.sources.map((s) => s.ref)).toEqual(["E14"]);
  });

  it("coerces a day sent as a string", async () => {
    const parsed = TOOLS[0]?.schema.safeParse({ day: "2" });
    expect(parsed?.success && parsed.data).toEqual({ day: 2 });
  });

  it.each([
    [{ day: 3 }, /day/],
    [{ after: "afternoon" }, /after: use a 24-hour time/],
    ["not json at all", /Invalid input/],
  ])("rejects bad input %j with a message for the model", async (input, message) => {
    const out = await runToolCall({ id: "c1", name: "find_sessions", input }, ctx);
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error).toMatch(message);
  });

  it("rejects get_directions without a destination", async () => {
    const out = await runToolCall({ id: "c1", name: "get_directions", input: {} }, ctx);
    expect(!out.ok && out.error).toMatch(/Invalid input: to/);
  });

  it("rejects an unknown tool, such as a made-up confirm_booking: the model cannot book", async () => {
    const out = await runToolCall({ id: "c1", name: "confirm_booking", input: { proposal_id: "x" } }, ctx);
    expect(out).toEqual({ ok: false, name: "confirm_booking", error: 'Unknown tool "confirm_booking".' });
  });

  it("turns a failed lookup into an error result instead of throwing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing: ToolContext = {
      supabase: () => {
        throw new Error("Supabase is down");
      },
    };
    const out = await runToolCall({ id: "c1", name: "find_sessions", input: {} }, failing);
    expect(out).toEqual({ ok: false, name: "find_sessions", error: "The lookup failed. Answer from the passages you have." });
  });
});

describe("spokenTime", () => {
  it.each([
    ["09:00", "en", "09:00 AM"],
    ["12:30", "en", "12:30 PM"],
    ["15:30", "en", "03:30 PM"],
    ["00:15", "en", "12:15 AM"],
    ["15:30", "ar", "03:30 م"],
    ["09:00", "ar", "09:00 ص"],
  ] as const)("%s in %s is %s", (time, lang, expected) => {
    expect(spokenTime(time, lang)).toBe(expected);
  });
});

describe("tool rules in the system prompt", () => {
  it("says to call a tool for exhibitor lists, since passages hold only a few rows", () => {
    const prompt = buildSystemPrompt(loadBookableSessions());
    expect(prompt).toMatch(/Always call find_exhibitor before naming exhibitors by hall, category or name/);
    expect(prompt).toMatch(/"Can I book[\s\S]*is a request to book: call[\s\S]*propose_booking, never just answer yes/);
    expect(prompt).toMatch(/a list made from\n\s+them alone is incomplete/);
    expect(prompt).toContain('hall "Hall A"');
  });
});

describe("bookable sessions in the system prompt", () => {
  it("loads the two workshops from data/agenda.csv", () => {
    expect(loadBookableSessions().map((s) => s.session_id)).toEqual(["D1-09", "D2-08"]);
  });

  it("lists every bookable session with day and time in both spoken forms, and says to ask when several fit", () => {
    const prompt = buildSystemPrompt(loadBookableSessions());
    expect(prompt).toContain(
      "D1-09: Workshop: Build a chatbot with retrieval in 90 minutes, Wednesday 2027-03-17, 01:30 PM to 03:00 PM",
    );
    expect(prompt).toContain(
      "D2-08: Workshop: Prompt and eval clinic, Thursday 2027-03-18, 01:30 PM to 03:00 PM (Arabic: 01:30 م إلى 03:00 م)",
    );
    expect(prompt).toMatch(/fits every workshop, so ask which one/);
    expect(prompt).toMatch(/the Help Desk sentence never answers it/);
  });
});

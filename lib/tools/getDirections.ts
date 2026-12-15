import "server-only";
import { z } from "zod";
import { loadExhibitors, type Exhibitor } from "@/lib/tools/data";
import { exhibitorSource, normalizeBooth } from "@/lib/tools/findExhibitor";
import { keywords, normalize, squashed, words } from "@/lib/tools/match";
import { ToolError, type ToolDefinition, type ToolResult, type ToolSource } from "@/lib/tools/types";

export const getDirectionsSchema = z.object({
  to: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The place to get to, in English, e.g. "Workshop Room", "prayer rooms", "P1 car park", "booth B04"'),
});

export type GetDirectionsInput = z.infer<typeof getDirectionsSchema>;

/** One venue-guide chunk as stored in `chunks` (source_ref is "page N: Section"). */
export type VenueChunk = { source_ref: string; content: string };

/** Sections that explain how to move around; added after the target's own section. */
const ROUTE_SECTIONS = ["Entrances", "Moving between halls"];

/** Most sources one call returns. */
export const MAX_DIRECTION_SOURCES = 4;

type Place = {
  name: string;
  /** English and Arabic ways to say it; matched after normalize(). */
  aliases: string[];
  /** Venue-guide sections (the part of source_ref after "page N: ") that describe it. */
  sections: string[];
};

/**
 * Every place the venue guide describes. Aliases include Arabic because the
 * model sometimes passes the visitor's words through untranslated.
 */
export const PLACES: Place[] = [
  { name: "Main Stage", aliases: ["main stage", "المسرح الرئيسي"], sections: ["Rooms and spaces"] },
  { name: "Room 1", aliases: ["room 1", "القاعه 1", "الغرفه 1"], sections: ["Rooms and spaces"] },
  { name: "Room 2", aliases: ["room 2", "القاعه 2", "الغرفه 2"], sections: ["Rooms and spaces"] },
  { name: "Workshop Room", aliases: ["workshop", "ورشه", "ورش"], sections: ["Rooms and spaces"] },
  { name: "Quiet room", aliases: ["quiet room", "الغرفه الهادئه"], sections: ["Rooms and spaces"] },
  { name: "VIP lounge", aliases: ["vip", "كبار الشخصيات"], sections: ["Rooms and spaces"] },
  { name: "Startup Stage", aliases: ["startup stage", "مسرح الشركات الناشئه"], sections: ["Rooms and spaces"] },
  { name: "Startup Alley", aliases: ["startup alley", "ممر الشركات الناشئه"], sections: ["Exhibition booths"] },
  { name: "Food Court", aliases: ["food court", "food", "lunch", "منطقه الطعام", "الطعام", "الغداء"], sections: ["Rooms and spaces"] },
  { name: "Terrace", aliases: ["terrace", "roof", "reception", "التراس", "السطح"], sections: ["Rooms and spaces"] },
  { name: "Hall A", aliases: ["hall a", "القاعه a", "القاعه ا"], sections: ["Exhibition booths", "Moving between halls"] },
  { name: "Hall B", aliases: ["hall b", "القاعه b", "القاعه ب"], sections: ["Exhibition booths", "Moving between halls"] },
  { name: "Entrance 1", aliases: ["entrance 1", "main entrance", "المدخل 1", "المدخل الرئيسي"], sections: ["Entrances"] },
  { name: "Entrance 2", aliases: ["entrance 2", "المدخل 2"], sections: ["Entrances"] },
  { name: "Help Desk", aliases: ["help desk", "lost property", "مكتب المساعده", "المفقودات"], sections: ["Entrances"] },
  { name: "Registration Desk", aliases: ["registration", "badge", "التسجيل", "الشاره"], sections: ["Entrances"] },
  { name: "Cloakroom", aliases: ["cloakroom", "خزانه الملابس", "الامانات"], sections: ["Entrances"] },
  { name: "First aid room", aliases: ["first aid", "medical", "الاسعافات", "الاسعاف"], sections: ["Entrances", "Safety"] },
  { name: "Prayer rooms", aliases: ["prayer", "mosque", "ablution", "مصلي", "صلاه", "الصلاه", "الوضوء"], sections: ["Entrances"] },
  { name: "P1 car park", aliases: ["p1", "parking", "car park", "موقف", "مواقف", "السيارات"], sections: ["Getting there"] },
  { name: "Metro", aliases: ["metro", "station", "المترو", "المحطه"], sections: ["Getting there"] },
  { name: "Taxi", aliases: ["taxi", "ride hailing", "pickup", "drop off", "تاكسي", "سياره اجره"], sections: ["Getting there"] },
  { name: "Shuttle bus", aliases: ["shuttle", "bus", "الحافله", "الباص"], sections: ["Getting there"] },
  { name: "Assembly point", aliases: ["assembly point", "emergency", "exit", "نقطه التجمع", "الطوارئ"], sections: ["Safety"] },
  { name: "Lifts", aliases: ["lift", "elevator", "wheelchair", "step free", "المصعد", "كرسي متحرك"], sections: ["Moving between halls"] },
  { name: "Exhibition booths", aliases: ["booth", "booths", "exhibition", "الاجنحه", "المعرض"], sections: ["Exhibition booths"] },
];

/** English aliases match whole words; Arabic aliases match inside words (ال, لل, بال prefixes). */
function aliasMatches(target: string, alias: string): boolean {
  const a = normalize(alias);
  if (/[؀-ۿ]/.test(a)) return target.includes(a);
  return ` ${target} `.includes(` ${a} `) || (a.length >= 4 && target.split(" ").some((w) => w.startsWith(a)));
}

export function matchPlaces(to: string): Place[] {
  const target = normalize(to);
  return PLACES.filter((p) => p.aliases.some((a) => aliasMatches(target, a)) || target === normalize(p.name));
}

/** An exhibitor named in `to` ("Lumen Displays", "booth B04"), so directions can go to its booth. */
export function matchExhibitor(to: string, exhibitors: Exhibitor[]): Exhibitor | undefined {
  const codes = words(to).map((w) => normalizeBooth(w)).filter((c): c is string => c !== null);
  const byBooth = exhibitors.find((e) => codes.includes(e.booth));
  if (byBooth) return byBooth;
  const t = squashed(to);
  return exhibitors.find((e) => {
    const name = squashed(e.name);
    return name.length >= 4 && (t.includes(name) || (t.length >= 4 && name.startsWith(t)));
  });
}

const sectionOf = (ref: string) => /^page \d+: (.+)$/.exec(ref)?.[1] ?? ref;

function toSource(c: VenueChunk): ToolSource {
  return { file: "venue-guide.pdf", ref: c.source_ref, content: c.content };
}

/**
 * Picks the venue-guide sections for a destination: the target's own sections,
 * then the sections on entrances and moving between halls, so the model can
 * describe a route. A destination the catalogue does not know falls back to
 * keyword overlap with the section text.
 */
export function pickDirections(to: string, chunks: VenueChunk[], exhibitors: Exhibitor[]): ToolResult {
  const places = matchPlaces(to);
  const exhibitor = matchExhibitor(to, exhibitors);
  const wanted: string[] = places.flatMap((p) => p.sections);
  if (exhibitor) wanted.unshift("Exhibition booths");

  let targets: VenueChunk[] = [];
  for (const section of wanted) {
    const chunk = chunks.find((c) => sectionOf(c.source_ref) === section);
    if (chunk && !targets.includes(chunk)) targets.push(chunk);
  }

  if (targets.length === 0 && !exhibitor) {
    // Not in the catalogue: rank sections by how many of the words they contain.
    const terms = keywords(to).filter((w) => w.length >= 3);
    targets = chunks
      .map((c) => {
        const hay = words(c.content);
        return { c, score: terms.filter((t) => hay.some((w) => w.startsWith(t))).length };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
      .map((x) => x.c);
  }

  if (targets.length === 0 && !exhibitor) {
    return { sources: [], note: `The venue guide has nothing about "${to}".` };
  }

  const route = ROUTE_SECTIONS.map((s) => chunks.find((c) => sectionOf(c.source_ref) === s)).filter(
    (c): c is VenueChunk => c !== undefined && !targets.includes(c),
  );
  const sources: ToolSource[] = [
    ...(exhibitor ? [exhibitorSource(exhibitor)] : []),
    ...[...targets, ...route].map(toSource),
  ].slice(0, MAX_DIRECTION_SOURCES);

  return {
    sources,
    note: "The kiosk does not know where the visitor is standing. Describe the route only with what these passages say.",
  };
}

const CACHE_MS = 10 * 60_000;
let cached: { at: number; chunks: VenueChunk[] } | undefined;

/** For tests. */
export function clearVenueCache(): void {
  cached = undefined;
}

export const getDirections: ToolDefinition<typeof getDirectionsSchema> = {
  name: "get_directions",
  description:
    "Get directions to a place at the venue: a room or stage, a hall, an entrance, the Help Desk, " +
    "prayer rooms, first aid, the P1 car park, the metro, taxis, or an exhibitor's booth. Returns " +
    "the venue-guide sections that say where it is and how to move between halls, as numbered " +
    "passages to cite.",
  schema: getDirectionsSchema,
  async run(input, ctx) {
    if (!cached || Date.now() - cached.at > CACHE_MS) {
      let query = ctx.supabase()
        .from("chunks")
        .select("source_ref, content")
        .eq("source_file", "venue-guide.pdf")
        .order("id");
      if (ctx.signal) query = query.abortSignal(ctx.signal);
      const { data, error } = await query;
      if (error) throw new ToolError(`venue guide query failed: ${error.message}`, { cause: error });
      cached = { at: Date.now(), chunks: (data ?? []) as VenueChunk[] };
    }
    return pickDirections(input.to, cached.chunks, loadExhibitors());
  },
};

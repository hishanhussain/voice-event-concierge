import "server-only";
import { z } from "zod";
import { loadExhibitors, type Exhibitor } from "@/lib/tools/data";
import { matchesAllWords, normalize, squashed } from "@/lib/tools/match";
import type { ToolDefinition, ToolResult, ToolSource } from "@/lib/tools/types";

/** Most exhibitors one call returns; a hall has 10 booths. */
export const MAX_EXHIBITORS = 10;

export const findExhibitorSchema = z.object({
  name: z.string().max(100).optional().describe('Company name or part of it, e.g. "Lumen" or "Kiosklab"'),
  category: z
    .string()
    .max(100)
    .optional()
    .describe(
      "Category or part of it: AI & Data, Retail Tech, Robotics, Cloud & Security, Smart Cities, " +
        "Hospitality, Investors, Fintech, Hardware, Immersive Tech, Startups",
    ),
  hall: z.string().max(50).optional().describe('"Hall A", "Hall B" or "Startup Alley" (inside Hall B)'),
  booth: z.string().max(10).optional().describe('Booth code, e.g. "B04", "A10" or "SA02"'),
});

export type FindExhibitorInput = z.infer<typeof findExhibitorSchema>;

/** "b4", "B 04", "booth b04" → "B04"; anything else → null. */
export function normalizeBooth(text: string): string | null {
  const m = /^(?:booth\s*)?(sa|a|b)\s*-?\s*(\d{1,2})$/i.exec(text.trim());
  return m ? `${m[1].toUpperCase()}${m[2].padStart(2, "0")}` : null;
}

function matchesHall(query: string, hall: string): boolean {
  // "B", "hall b", "Hall-B": compare by letter so "Hall B" also finds Startup Alley (Hall B).
  const letter = /^(?:hall\s*)?([ab])$/i.exec(normalize(query))?.[1];
  if (letter) return normalize(hall).includes(`hall ${letter}`);
  return matchesAllWords(query, hall);
}

function matchesName(query: string, name: string): boolean {
  const q = squashed(query);
  return matchesAllWords(query, name) || (q.length >= 3 && squashed(name).includes(q));
}

/** Applies every filter of find_exhibitor; all combine with AND. Keeps file order (by booth). */
export function filterExhibitors(rows: Exhibitor[], input: FindExhibitorInput): Exhibitor[] {
  let out = rows;
  if (input.name) {
    const name = input.name;
    out = out.filter((e) => matchesName(name, e.name));
  }
  if (input.category) {
    const category = input.category;
    out = out.filter((e) => matchesAllWords(category, e.category));
  }
  if (input.hall) {
    const hall = input.hall;
    out = out.filter((e) => matchesHall(hall, e.hall));
  }
  if (input.booth) {
    const booth = normalizeBooth(input.booth);
    out = booth === null ? [] : out.filter((e) => e.booth === booth);
  }
  return out;
}

/** One exhibitor as a source, in the same shape as the exhibitors.csv chunks from ingest. */
export function exhibitorSource(e: Exhibitor): ToolSource {
  return {
    file: "exhibitors.csv",
    ref: e.exhibitor_id,
    content: [
      `Exhibitor ${e.exhibitor_id} · ${e.name} · ${e.hall}, booth ${e.booth}`,
      `${e.name} (${e.category}) is at booth ${e.booth} in ${e.hall}.`,
      e.description,
    ].join("\n"),
  };
}

export function runFindExhibitor(input: FindExhibitorInput, rows: Exhibitor[]): ToolResult {
  const found = filterExhibitors(rows, input);
  if (found.length === 0) return { sources: [], note: "No exhibitors match these filters." };
  const shown = found.slice(0, MAX_EXHIBITORS);
  return {
    sources: shown.map(exhibitorSource),
    note: found.length > shown.length ? `Showing the first ${shown.length} of ${found.length} matching exhibitors.` : undefined,
  };
}

export const findExhibitor: ToolDefinition<typeof findExhibitorSchema> = {
  name: "find_exhibitor",
  description:
    "Look up exhibitors by company name, category, hall or booth code. Use it for where a company's " +
    "booth is, who is at a booth, which companies show a kind of product, and always to list the " +
    'exhibitors in a hall (e.g. hall "Hall A"): the search passages hold only a few. All filters are ' +
    "optional and combine with AND. Returns each exhibitor's hall, booth and description as a " +
    "numbered passage to cite.",
  schema: findExhibitorSchema,
  async run(input) {
    return runFindExhibitor(input, loadExhibitors());
  },
};

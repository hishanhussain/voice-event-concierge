/**
 * Client-side parsing for /api/chat. Two jobs:
 *
 * 1. Read the server-sent event stream into typed events (sources, text,
 *    booking_proposal, booking_unavailable, done, error). Network chunks can split an event, a line or even a UTF-8
 *    character anywhere, so the parser buffers until a blank line ends an event.
 * 2. Split answer text into segments for display: plain text, [n] citation
 *    markers (shown as source chips) and left-to-right runs such as "13:30",
 *    "12:30-13:30", "B04" or "D1-09" that must keep their order inside
 *    right-to-left Arabic text.
 *
 * No React and no server imports: this runs in the browser and in Vitest.
 */
import { z } from "zod";
import { bookingProposalSchema, bookingUnavailableSchema } from "@/lib/booking";

// ---------------------------------------------------------------------------
// Chat events (mirrors app/api/chat/route.ts)

export const sourcePassageSchema = z.object({
  n: z.number().int().positive(),
  file: z.string(),
  ref: z.string(),
  content: z.string(),
  /** Search passages have both; tool results (lib/tools) have neither. */
  score: z.number().nullable(),
  similarity: z.number().nullable(),
});
export type SourcePassage = z.infer<typeof sourcePassageSchema>;

export const ANSWER_KINDS = ["llm", "llm_fallback", "help_desk", "busy", "daily_limit", "minute_limit"] as const;
export type AnswerKind = (typeof ANSWER_KINDS)[number];

const nullableNumber = z.number().nullable();

/** With a daily_limit or minute_limit answer: which limit, so the screen can show and count it down. */
export const limitNoticeSchema = z.object({
  service: z.enum(["groq", "voyage", "kiosk"]),
  scope: z.enum(["minute", "daily"]),
  unit: z.enum(["requests", "tokens"]).nullable(),
  limit: nullableNumber,
  reset_seconds: nullableNumber,
});
export type LimitNoticeData = z.infer<typeof limitNoticeSchema>;

const eventSchemas = {
  sources: z.object({ passages: z.array(sourcePassageSchema) }),
  text: z.object({ text: z.string() }),
  booking_proposal: bookingProposalSchema,
  booking_unavailable: bookingUnavailableSchema,
  done: z.object({
    /** For /api/log (first_audio_ms). Optional so an older server still parses. */
    request_id: z.uuid().optional(),
    answer_kind: z.enum(ANSWER_KINDS),
    top_similarity: nullableNumber,
    timings: z.object({
      embed_ms: nullableNumber,
      search_ms: nullableNumber,
      llm_first_token_ms: nullableNumber,
      total_ms: nullableNumber,
    }),
    tokens: z.object({ input: nullableNumber, output: nullableNumber }),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    tool_calls: z.array(z.string()).default([]),
    /** "keyword_only": answered with keyword search because the embedding service was at its limit. */
    embed_source: z.enum(["voyage", "cloudflare", "cache", "keyword_only"]).nullable().optional(),
    notice: limitNoticeSchema.nullable().optional(),
  }),
  error: z.object({ code: z.string(), message: z.string() }),
};

type EventName = keyof typeof eventSchemas;
export type ChatEvent = {
  [K in EventName]: { type: K; data: z.infer<(typeof eventSchemas)[K]> };
}[EventName];

/** One raw server-sent event: its name and its (joined) data lines. */
export type RawSseEvent = { event: string; data: string };

/**
 * Incremental SSE parser. Feed it decoded text as it arrives; it returns the
 * events completed so far and keeps any partial event for the next call.
 * Follows the parts of the SSE spec the route uses: `event:` and `data:`
 * fields, `:` comments, LF or CRLF line ends, multi-line data.
 */
export function createSseParser() {
  let buffer = "";
  let event = "";
  let data: string[] = [];

  function line(text: string, out: RawSseEvent[]) {
    if (text === "") {
      if (data.length > 0) out.push({ event: event || "message", data: data.join("\n") });
      event = "";
      data = [];
      return;
    }
    if (text.startsWith(":")) return; // comment / keep-alive
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    // id and retry are not used by the kiosk
  }

  return {
    feed(chunk: string): RawSseEvent[] {
      buffer += chunk;
      const out: RawSseEvent[] = [];
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        let text = buffer.slice(0, nl);
        if (text.endsWith("\r")) text = text.slice(0, -1);
        buffer = buffer.slice(nl + 1);
        line(text, out);
      }
      return out;
    },
    /** Call at end of stream: completes an event that had no final blank line. */
    end(): RawSseEvent[] {
      const out: RawSseEvent[] = [];
      if (buffer !== "") line(buffer.replace(/\r$/, ""), out);
      buffer = "";
      line("", out);
      return out;
    },
  };
}

/** Validates a raw event. Unknown event names and bad payloads give null. */
export function toChatEvent(raw: RawSseEvent): ChatEvent | null {
  if (!Object.hasOwn(eventSchemas, raw.event)) return null;
  const name = raw.event as EventName;
  let json: unknown;
  try {
    json = JSON.parse(raw.data);
  } catch {
    return null;
  }
  const parsed = eventSchemas[name].safeParse(json);
  return parsed.success ? ({ type: name, data: parsed.data } as ChatEvent) : null;
}

/** Reads a /api/chat response body as typed events, in order. */
export async function* readChatStream(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = createSseParser();
  try {
    while (true) {
      const { done, value } = await reader.read();
      const raws = done
        ? [...parser.feed(decoder.decode()), ...parser.end()]
        : parser.feed(decoder.decode(value, { stream: true }));
      for (const raw of raws) {
        const event = toChatEvent(raw);
        if (event) yield event;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// Answer text segments

export type AnswerSegment =
  | { kind: "text"; text: string }
  /** Times, ranges and codes: render with dir="ltr" isolated from the text around them. */
  | { kind: "ltr"; text: string }
  /** One citation marker; "[2][4]" and "[2, 4]" give two of these. */
  | { kind: "cite"; n: number };

/** "[1]", "[12]", "[1, 2]", also Arabic-Indic digits and the Arabic comma. */
const CITE = /\[([0-9٠-٩]{1,2}(?:\s*[,،]\s*[0-9٠-٩]{1,2})*)\]/g;
/** A marker still being streamed at the very end of the text: "[", "[1", "[1, ". */
const PARTIAL_CITE = /\[[0-9٠-٩,،\s]{0,8}$/;

const D = "[0-9٠-٩]";
/** 09:30, 9:30, also "03:30 PM", "3:30pm" and the Arabic "03:30 م" / "09:00 ص". */
const TIME = `${D}{1,2}:${D}{2}(?:\\s?(?:[AaPp]\\.?[Mm]|[صم])(?![\\p{L}\\p{N}]))?`;
/**
 * Runs that must read left to right in any paragraph direction:
 * - times and time ranges: 13:30, 9:45, 12:30-13:30, 12:30 – 13:30, with an
 *   optional AM/PM (or Arabic ص/م) kept in the same run: 03:30 PM, 01:30 م
 * - booth, session, speaker and car-park codes: B04, A01, D1-09, S11, P1
 * Plain numbers and words are left to the browser's bidi algorithm.
 */
const LTR_RUN = new RegExp(
  `${TIME}(?:\\s?[-–—]\\s?${TIME})?|(?<![\\p{L}\\p{N}])[A-Z]{1,3}[0-9]{1,3}(?:-[0-9]{1,3})?(?![\\p{L}\\p{N}])`,
  "gu",
);

function toWesternDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

function pushText(out: AnswerSegment[], text: string) {
  if (text === "") return;
  let last = 0;
  for (const m of text.matchAll(LTR_RUN)) {
    const at = m.index;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    out.push({ kind: "ltr", text: m[0] });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
}

/**
 * Splits answer text into display segments. While `streaming`, a citation
 * marker cut off at the end ("... Hall B [") is held back so the visitor never
 * sees a stray bracket flash before it turns into a chip.
 */
export function segmentAnswer(text: string, options: { streaming?: boolean } = {}): AnswerSegment[] {
  let body = text;
  if (options.streaming) {
    const partial = PARTIAL_CITE.exec(body);
    if (partial) body = body.slice(0, partial.index);
  }
  const out: AnswerSegment[] = [];
  let last = 0;
  for (const m of body.matchAll(CITE)) {
    // "Hall B [1]": the chip has its own padding, so drop the space before it.
    pushText(out, body.slice(last, m.index).replace(/[ \t]+$/, ""));
    for (const n of m[1].split(/[,،]/)) out.push({ kind: "cite", n: Number(toWesternDigits(n.trim())) });
    last = m.index + m[0].length;
  }
  pushText(out, body.slice(last));
  return out;
}

/** The passage numbers an answer cites, first-cited first, without repeats. */
export function citedNumbers(text: string): number[] {
  const seen: number[] = [];
  for (const seg of segmentAnswer(text)) {
    if (seg.kind === "cite" && !seen.includes(seg.n)) seen.push(seg.n);
  }
  return seen;
}

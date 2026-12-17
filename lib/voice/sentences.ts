/**
 * Turns the streaming answer text into sentences the kiosk can speak, one at a
 * time, as soon as each is complete (M10). English and Arabic.
 *
 * - Hard ends: `.` `!` `?` `؟` `…` `۔` and line breaks (list items, paragraphs).
 *   A run like "?!" or "..." counts as one end, and closing quotes or brackets
 *   after it stay with the sentence.
 * - An end only counts when whitespace follows and then something to say, so
 *   the splitter waits one token to see it. That keeps these whole:
 *   decimals and versions ("3.5", "v2.1"), web and mail addresses
 *   ("dunebridge.ae"), list numbers ("1. Badges"), titles ("Dr. Layla"), and
 *   lowercase follow-ons ("3 p.m. in Hall B", "e.g. the lounge").
 * - Soft breaks: `،` `,` `؛` `;` `:` are never sentence ends, but a sentence
 *   that runs past SOFT_MAX_CHARS is cut at its last one (only when a space
 *   follows, so "13:30" is never cut). That keeps the first spoken sentence
 *   short, so speech starts sooner, and keeps most pieces under Orpheus's
 *   200-character limit.
 * - `[n]` citation markers are removed (also "[1, 2]", "[١]"), along with the
 *   space before them. A marker split across chunks ("Hall B [" + "1].") is held
 *   back until it is complete. Markdown emphasis, headings and list bullets are
 *   removed too, so the voice never reads "asterisk".
 *
 * No React and no server imports: this runs in the browser and in Vitest.
 */

/** A sentence longer than this is cut at its last comma-like mark. */
export const SOFT_MAX_CHARS = 160;
/** Orpheus takes at most 200 characters per request (CLAUDE.md). */
export const ORPHEUS_MAX_CHARS = 200;

const CITE = /\s*\[[0-9٠-٩]{1,2}(?:\s*[,،]\s*[0-9٠-٩]{1,2})*\]/g;
/** A marker still arriving at the end of the buffer: "[", "[1", "[1, ". */
const PARTIAL_CITE = /\[[0-9٠-٩,،\s]{0,8}$/;

const HARD_END = /[.!?؟…۔]/;
const SOFT_BREAK = /[,،;؛:]/;
/** Closing marks that belong to the sentence before them. */
const CLOSERS = /["'”’»)\]]/;

/** Words that end in "." but do not end a sentence (lowercased, without the dot). */
const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "st", "mt", "no", "vs", "jr", "sr",
  "inc", "ltd", "co", "approx", "dept", "e.g", "i.e", "a.m", "p.m", "fig",
]);

/** Removes [n] citation markers and the space before each. */
export function stripCitations(text: string): string {
  return text.replace(CITE, "");
}

/** Markdown the model sometimes writes, which a voice would read aloud. */
function stripMarkdown(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, "") // headings
    .replace(/^\s*(?:[-*•]|[0-9٠-٩]{1,2}[.)])\s+/, "") // bullets and numbered items
    .replace(/(\*\*|__|\*|`)/g, ""); // emphasis and code
}

/** Tidies one finished sentence for speech; "" when there is nothing to say. */
export function cleanForSpeech(text: string): string {
  const out = stripMarkdown(stripCitations(text))
    .replace(/\s+/g, " ")
    // "Hall B ." after a removed marker -> "Hall B."
    .replace(/\s+([.!?؟…۔,،;؛:])/g, "$1")
    // "Hello. [1]." leaves "Hello.." once the marker is gone; "..." stays an ellipsis.
    .replace(/(?<!\.)\.\.(?!\.)/g, ".")
    .trim();
  return /[\p{L}\p{N}]/u.test(out) ? out : "";
}

function isAbbreviation(before: string): boolean {
  const word = /([\p{L}.]+)$/u.exec(before)?.[1];
  if (!word) return false;
  return ABBREVIATIONS.has(word.toLowerCase().replace(/^\.+/, ""));
}

/** The sentence so far is only a list number ("1", "12"): "1." starts an item. */
function isListNumber(before: string): boolean {
  return /^\s*[0-9٠-٩]{1,2}$/.test(before);
}

type Cut = { at: number; next: number };

/**
 * Finds the first complete sentence in `text`. `at` is where it ends (after any
 * closers); `next` is where the following sentence starts. With `final`, the
 * end of the text counts as the following whitespace.
 */
function findHardEnd(text: string, final: boolean): Cut | null {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "\n") return { at: i, next: i + 1 };
    if (!HARD_END.test(ch)) continue;

    let end = i + 1;
    while (end < text.length && (HARD_END.test(text[end] ?? "") || CLOSERS.test(text[end] ?? ""))) end++;

    if (end === text.length) {
      if (final) return { at: end, next: end };
      return null; // wait: the next chunk says whether a space follows
    }
    if (!/\s/.test(text[end] ?? "")) {
      i = end - 1; // "3.5", "dunebridge.ae", "D1.": not an end
      continue;
    }
    let next = end;
    while (next < text.length && /[ \t\r]/.test(text[next] ?? "")) next++;
    if (next === text.length && !final) return null; // the next word decides

    const before = text.slice(0, i);
    const following = text[next] ?? "";
    if (ch === ".") {
      if (isListNumber(before) || isAbbreviation(before)) {
        i = end - 1;
        continue;
      }
      if (/\p{Ll}/u.test(following)) {
        i = end - 1; // "3 p.m. in Hall B": a lowercase word carries on the sentence
        continue;
      }
    }
    return { at: end, next };
  }
  return null;
}

/** For a sentence that has run long: cut after its last comma-like mark that has a space after it. */
function findSoftBreak(text: string, max: number): Cut | null {
  if (text.length <= max) return null;
  for (let i = Math.min(text.length - 2, max); i > 0; i--) {
    if (SOFT_BREAK.test(text[i] ?? "") && /\s/.test(text[i + 1] ?? "")) {
      // Too early a cut would make a tiny fragment; wait for a later one instead.
      if (i < max / 3) return null;
      return { at: i + 1, next: i + 2 };
    }
  }
  return null;
}

export type SentenceSplitter = {
  /** Adds streamed text; returns the sentences it completed, cleaned for speech. */
  push(chunk: string): string[];
  /** The stream ended: returns whatever is left as the last sentence(s). */
  flush(): string[];
};

export function createSentenceSplitter(options: { softMaxChars?: number } = {}): SentenceSplitter {
  const softMax = options.softMaxChars ?? SOFT_MAX_CHARS;
  /** Text not yet spoken, citation markers already removed. */
  let pending = "";
  /** A citation marker that may still be arriving. */
  let tail = "";

  function take(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const cut = findHardEnd(pending, final) ?? findSoftBreak(pending, softMax);
      if (!cut) break;
      const sentence = cleanForSpeech(pending.slice(0, cut.at));
      pending = pending.slice(cut.next);
      if (sentence !== "") out.push(sentence);
    }
    return out;
  }

  return {
    push(chunk) {
      let text = tail + chunk;
      tail = "";
      const partial = PARTIAL_CITE.exec(text);
      if (partial) {
        tail = text.slice(partial.index);
        text = text.slice(0, partial.index);
      }
      pending += stripCitations(text);
      return take(false);
    },
    flush() {
      // A "[" that never became a marker is ordinary text after all.
      pending += stripCitations(tail);
      tail = "";
      const out = take(true);
      const rest = cleanForSpeech(pending);
      pending = "";
      if (rest !== "") out.push(rest);
      return out;
    },
  };
}

/** Splits a whole text into sentences (the streaming splitter fed in one go). */
export function splitSentences(text: string): string[] {
  const splitter = createSentenceSplitter();
  return [...splitter.push(text), ...splitter.flush()];
}

/**
 * Cuts text into pieces of at most `max` characters for Orpheus: at sentence
 * ends first, then at comma-like marks, then between words. A single word
 * longer than `max` (never in this data) is cut hard.
 */
export function splitForTts(text: string, max: number = ORPHEUS_MAX_CHARS): string[] {
  const pieces: string[] = [];
  const add = (piece: string) => {
    const p = piece.trim();
    if (p !== "") pieces.push(p);
  };

  for (const sentence of splitSentences(text)) {
    let rest = sentence;
    while (rest.length > max) {
      const window = rest.slice(0, max + 1);
      let cut = -1;
      for (let i = window.length - 2; i > 0; i--) {
        if (SOFT_BREAK.test(window[i] ?? "") && window[i + 1] === " ") {
          cut = i + 1;
          break;
        }
      }
      if (cut < max / 3) cut = window.lastIndexOf(" ");
      if (cut <= 0) cut = max;
      add(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    add(rest);
  }

  // Join short neighbours back up: fewer requests on Orpheus's ~100 a day.
  const packed: string[] = [];
  for (const piece of pieces) {
    const last = packed.at(-1);
    if (last !== undefined && last.length + 1 + piece.length <= max) packed[packed.length - 1] = `${last} ${piece}`;
    else packed.push(piece);
  }
  return packed;
}

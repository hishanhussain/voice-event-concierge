/**
 * A strict yes/no matcher for a spoken reply while a booking card is open
 * (M10). Nothing else uses it: with no card open, speech is a question.
 *
 * Strict means the whole reply must be made of yes words (or no words), plus
 * a few polite fillers ("please", "thanks", "من فضلك"). Anything else is
 * "unclear", and the kiosk asks again. So:
 *
 *   "yes", "yeah, book it", "Yes please!", "نعم", "أيوه أكد"     -> yes
 *   "no", "no thanks", "cancel", "لا شكرا", "ألغِ"                -> no
 *   "yes but not that one", "maybe", "no, book it", "yes no",
 *   "book the other one", "لا مانع", "I said yes, I think"       -> unclear
 *
 * A wrong "yes" books a seat the visitor did not want; a wrong "unclear" only
 * costs one more question. So mixed or extra words are never guessed at.
 *
 * No React and no server imports: this runs in the browser and in Vitest.
 */

export type ConfirmIntent = "yes" | "no" | "unclear";

/**
 * Lowercase, no punctuation, no Arabic diacritics or tatweel, one spelling for
 * alef (أ إ آ ٱ -> ا), teh marbuta (ة -> ه) and alef maqsura (ى -> ي), so
 * "أيوة" and "ايوه" are the same word. Curly apostrophes become straight.
 */
export function normalizeReply(text: string): string {
  return text
    .toLowerCase()
    .replace(/[ؐ-ًؚ-ٰٟۖ-ۭـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[’‘`]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Phrases are written already normalized (see normalizeReply). */
const YES = [
  // English
  "yes", "yeah", "yea", "yep", "yup", "yes yes", "sure", "of course", "ok", "okay",
  "confirm", "confirmed", "confirm it", "confirm the booking", "confirm booking",
  "book it", "book", "book me", "book me in", "book that", "go ahead", "do it",
  "that's right", "correct",
  // Arabic: نعم، أيوه، ايوه، أكيد، تمام، أكد, and a few close relatives
  "نعم", "ايوه", "ايوا", "ايو", "اكيد", "تمام", "اكد", "اكد الحجز", "اكدي", "موافق", "طبعا",
  "احجز", "احجزه", "احجزها", "احجز لي", "احجزلي", "احجز المقعد", "يلا",
];

const NO = [
  // English
  "no", "nope", "nah", "no no", "cancel", "cancel it", "cancel that", "cancel the booking",
  "don't", "do not", "don't book", "don't book it", "do not book", "not now", "never mind",
  "stop", "no way",
  // Arabic
  "لا", "لاء", "لا لا", "كلا", "الغ", "الغي", "الغاء", "الغي الحجز", "الغاء الحجز",
  "لا تحجز", "ما ابي", "ما ابغي", "ما ابغا", "مو لازم", "بلاش", "خلاص لا",
];

/** Polite words that can go with either answer without changing it. */
const FILLER = [
  "please", "thanks", "thank you", "thank you very much", "ok", "okay", "please do", "now",
  "من فضلك", "لو سمحت", "شكرا", "شكرا لك", "يا ريت", "الحين", "خلاص",
];

type Phrase = { words: string[]; kind: "yes" | "no" | "filler" };

/** Longest phrases first, so "no thanks" is not read as "no" + an unknown word. */
const PHRASES: Phrase[] = [
  ...YES.map((p) => ({ words: p.split(" "), kind: "yes" as const })),
  ...NO.map((p) => ({ words: p.split(" "), kind: "no" as const })),
  ...FILLER.map((p) => ({ words: p.split(" "), kind: "filler" as const })),
].sort((a, b) => b.words.length - a.words.length);

/** Lone words, for the Arabic "و" (and) prefix: "واكد" is "و" + "اكد". */
const SINGLE = new Map(
  PHRASES.filter((p) => p.words.length === 1).map((p) => [p.words[0], p.kind] as const),
);

function matchAt(words: string[], i: number): Phrase | null {
  for (const phrase of PHRASES) {
    if (phrase.words.every((w, j) => words[i + j] === w)) return phrase;
  }
  return null;
}

/** Every word must belong to a yes, no or filler phrase; yes and no together are unclear. */
export function matchConfirmIntent(text: string): ConfirmIntent {
  const words = normalizeReply(text).split(" ").filter((w) => w !== "");
  if (words.length === 0 || words.length > 8) return "unclear";

  let yes = false;
  let no = false;
  for (let i = 0; i < words.length; ) {
    const phrase = matchAt(words, i);
    let kind: Phrase["kind"] | undefined = phrase?.kind;
    let length = phrase?.words.length ?? 1;
    if (!phrase) {
      const word = words[i] ?? "";
      kind = word.length > 2 && word.startsWith("و") ? SINGLE.get(word.slice(1)) : undefined;
      length = 1;
    }
    if (kind === undefined) return "unclear"; // a word that is not yes, no or polite
    if (kind === "yes") yes = true;
    if (kind === "no") no = true;
    i += length;
  }
  if (yes && !no) return "yes";
  if (no && !yes) return "no";
  return "unclear"; // both, or only fillers ("please")
}

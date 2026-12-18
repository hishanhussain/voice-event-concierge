/**
 * Language detection for questions. The answer follows the language of the
 * question, not the UI toggle (CLAUDE.md); the toggle is only the fallback for
 * text with no words at all (e.g. "D1-09").
 *
 * A question is Arabic when its first word is Arabic, or when at least half of
 * its words are. Spoken questions start with the question word (وين، أين، متى
 * / Where, What), while names of halls, brands and talks are often in Latin
 * script. So "وين Main Stage" and "أين جناح Kiosklab؟" are Arabic, and
 * "Where is the prayer room (غرفة الصلاة)?" is English. Words are counted, not
 * letters, so one long brand name does not outweigh the question.
 * Other Arabic-script languages (Persian, Urdu) count as Arabic.
 */

export type Lang = "en" | "ar";

export const LANGS: readonly Lang[] = ["en", "ar"];

const ARABIC_LETTER = /(?=\p{L})\p{Script=Arabic}/u;
const OTHER_LETTER = /(?=\p{L})\P{Script=Arabic}/u;
const DIGIT = /\p{Nd}/u;

/** True if the text has at least one Arabic-script letter (Arabic-Indic digits do not count). */
export function hasArabicScript(text: string): boolean {
  return ARABIC_LETTER.test(text);
}

export function detectLang(text: string, fallback: Lang = "en"): Lang {
  let arabic = 0;
  let other = 0;
  let first: Lang | null = null;
  for (const word of text.split(/\s+/)) {
    // Session ids and booth codes (D1-09, SA02) say nothing about the language.
    if (DIGIT.test(word)) continue;
    if (ARABIC_LETTER.test(word)) arabic += 1;
    else if (OTHER_LETTER.test(word)) other += 1;
    else continue; // digits, punctuation
    first ??= arabic > 0 ? "ar" : "en";
  }
  if (first === null) return fallback;
  return first === "ar" || arabic >= other ? "ar" : "en";
}

/**
 * Removes Arabic diacritics (tashkeel: fatha, kasra, shadda, sukun, tanween…),
 * Quranic marks and tatweel. Whisper often writes them on every letter
 * ("مَتَا الْكَلِمَاتِ"), but the event data has none, so they push the question
 * away from the passages in both full-text and vector search.
 */
export function stripArabicDiacritics(text: string): string {
  return text.replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, "");
}

/**
 * Persian and Urdu letter forms that Whisper sometimes writes in Arabic
 * ("الکلمات" with keheh ک, farsi yeh ی, "ديسپليس" with peh پ), mapped to the Arabic letters the
 * event data uses, so search and the model see ordinary Arabic.
 */
export function normalizeArabicLetters(text: string): string {
  return text
    .replace(/[\u06A9\u06AA]/g, "\u0643") // ک ڪ -> ك
    .replace(/[\u06CC\u06D0]/g, "\u064A") // ی ې -> ي
    .replace(/\u06C1/g, "\u0647") // ہ -> ه
    .replace(/\u067E/g, "\u0628") // پ -> ب ("ديسپليس")
    .replace(/\u0686/g, "\u062C") // چ -> ج
    .replace(/\u0698/g, "\u0632"); // ژ -> ز
}

/** The `dir` attribute for a whole screen in this language. */
export function dirFor(lang: Lang): "rtl" | "ltr" {
  return lang === "ar" ? "rtl" : "ltr";
}

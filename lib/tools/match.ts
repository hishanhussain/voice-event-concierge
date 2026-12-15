/**
 * Small, predictable text matching for the tools. The data is tiny (25 sessions,
 * 25 exhibitors, 7 venue sections), so plain word matching is enough and costs
 * no embedding call (Voyage allows 3 requests a minute without a card).
 */

/**
 * Lowercases, strips accents and Arabic diacritics, folds Arabic letter variants
 * (أ إ آ → ا, ة → ه, ى → ي), turns Arabic-Indic digits into 0-9 and "&" into
 * "and", and replaces other punctuation with spaces.
 */
export function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ًͯ-ٰٟ]/g, "")
    .toLowerCase()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function words(text: string): string[] {
  const n = normalize(text);
  return n === "" ? [] : n.split(" ");
}

/** "robots" matches "robot", "startup" matches "startups", "ai" matches "ai". */
function wordMatches(queryWord: string, word: string): boolean {
  if (word === queryWord) return true;
  if (queryWord.length >= 3 && word.startsWith(queryWord)) return true;
  return queryWord.length >= 4 && queryWord.endsWith("s") && word === queryWord.slice(0, -1);
}

/** True when the haystack has a matching word for this one query word. */
export function hasWord(haystack: string | string[], queryWord: string): boolean {
  const hay = Array.isArray(haystack) ? haystack : words(haystack);
  return hay.some((w) => wordMatches(queryWord, w));
}

/** True when every word of the query matches a word of the haystack. */
export function matchesAllWords(query: string, haystack: string): boolean {
  const q = words(query);
  if (q.length === 0) return false;
  const hay = words(haystack);
  return q.every((w) => hasWord(hay, w));
}

/** "Kiosk Lab" vs "Kiosklab": compare with the spaces taken out. */
export function squashed(text: string): string {
  return normalize(text).replace(/ /g, "");
}

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "in", "on", "at", "to", "for", "about", "with", "from",
  "is", "are", "any", "me", "my", "what", "which", "who", "where", "when", "show", "find", "list",
  "session", "sessions", "talk", "talks", "event", "events", "day",
]);

/** The words of a free-text query that carry meaning. */
export function keywords(text: string): string[] {
  return [...new Set(words(text).filter((w) => !STOPWORDS.has(w)))];
}

/**
 * Reads a time the way a model or a visitor might write it and returns "HH:MM"
 * (24-hour), or null. Accepts "14:00", "14", "9:45", "9.45", "2 PM", "2:30pm",
 * "2 p.m.", Arabic-Indic digits and the Arabic "ص" (AM) and "م" (PM).
 */
export function parseTime(text: string): string | null {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/\./g, (m, offset: number, s: string) => (/\d/.test(s[offset + 1] ?? "") ? ":" : ""))
    .replace(/\s+/g, " ");
  const m = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(am|pm|ص|م)?$/.exec(t);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  const suffix = m[3];
  if (minute > 59) return null;
  if (suffix) {
    if (hour < 1 || hour > 12) return null;
    const pm = suffix === "pm" || suffix === "م";
    if (pm && hour !== 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
  } else if (hour > 23) {
    return null;
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

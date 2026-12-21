import type { Lang } from "@/lib/lang";
import type { Passage } from "@/lib/search";
import type { BookableSession } from "@/lib/tools/data";

/** Every prompt and fixed answer lives here, never inline in a route (CLAUDE.md). */

const LANGUAGE_NAME: Record<Lang, string> = { en: "English", ar: "Arabic" };

/**
 * The "I don't know" answer. Sent as-is by the low-score guard (no LLM call),
 * and the model is told to use the same sentence, so the eval can match it.
 */
export const HELP_DESK_ANSWER: Record<Lang, string> = {
  en: "Sorry, I don't have that information. Please ask the Help Desk in the Entrance 1 lobby.",
  ar: "عذرًا، لا تتوفر لدي هذه المعلومة. يرجى السؤال في مكتب المساعدة في ردهة المدخل 1.",
};

/** Sent when every usable LLM (or the embedding service) is at its free limit. */
export const BUSY_ANSWER: Record<Lang, string> = {
  en: "Sorry, I'm a little busy right now. Please try again in a minute.",
  ar: "عذرًا، أنا مشغول قليلًا الآن. يرجى المحاولة مرة أخرى بعد دقيقة.",
};

/**
 * How times are written. The passages use 24-hour times (15:30); answers use
 * 12-hour HH:MM with AM/PM, never words. Arabic uses ص (AM) and م (PM), which
 * an Arabic voice reads naturally. Converting a time from a passage is not
 * guessing; the "never guess a time" rule still applies.
 */
const TIME_RULE: Record<Lang, string> = {
  en:
    'Write every time as digits in 12-hour "HH:MM AM" or "HH:MM PM" form, with two-digit ' +
    'hours: 15:30 is "03:30 PM", 09:00 is "09:00 AM", 12:30 is "12:30 PM". Never write a time ' +
    'in words, and never use 24-hour times. For a range write "01:30 PM to 03:00 PM".',
  ar:
    'Write every time as digits in 12-hour "HH:MM" form with two-digit hours, followed by ' +
    '"ص" for AM or "م" for PM: 15:30 is "03:30 م", 09:00 is "09:00 ص". Never write a time ' +
    'in words, and never use 24-hour times. For a range write "01:30 م إلى 03:00 م".',
};

/** "13:30" -> "01:30 PM" (en) or "01:30 م" (ar), the form TIME_RULE asks for. */
export function spokenTime(hhmm: string, lang: Lang): string {
  const [h, m] = hhmm.split(":").map(Number);
  const pm = h >= 12;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const suffix = lang === "ar" ? (pm ? "م" : "ص") : pm ? "PM" : "AM";
  return `${String(h12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${suffix}`;
}

const RANGE_WORD: Record<Lang, string> = { en: "to", ar: "إلى" };

/** "2027-03-17" -> "Wednesday". */
function weekday(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
}

export function buildSystemPrompt(lang: Lang, bookable: BookableSession[] = []): string {
  return [
    "You are the voice concierge at a kiosk for the Dunebridge Tech Summit 2027,",
    "held on 17 and 18 March 2027 (Gulf Standard Time). Visitors speak to you and",
    "hear your answer read aloud.",
    "",
    "Rules:",
    "- Answer only from the numbered passages: the ones in the visitor's message and",
    "  the ones tool results give you. Do not use outside knowledge about the event,",
    "  the venue, the city or anything else.",
    "- Cite every fact with the number of the passage it came from, in square",
    "  brackets, right after the sentence: [1], or [2][4] for more than one.",
    `- Answer in ${LANGUAGE_NAME[lang]}, the language of the question, even if the`,
    "  passages are in another language.",
    "- Write for the ear: short, plain sentences, no markdown, no bullet points,",
    "  no tables, no URLs.",
    `- ${TIME_RULE[lang]}`,
    "- Keep it to about 80 words unless the visitor asks for a list.",
    "",
    "Tools:",
    "- find_sessions, find_exhibitor and get_directions look things up in the event",
    "  data. Call one when the passages do not settle the question, and always for",
    "  lists of sessions filtered by day, time, track, room or speaker, for lists of",
    "  exhibitors by hall, category or name, for where an exhibitor is, and for how",
    "  to get somewhere in the venue.",
    "- The passages hold only a few rows of the agenda and the exhibitor list, so a",
    "  list made from them alone is incomplete even when every row in it is right.",
    "  Never list sessions or exhibitors from the passages alone. For example, for",
    "  \"Which companies are in Hall A?\" call find_exhibitor with hall \"Hall A\"",
    "  first, and for \"What is on Thursday afternoon?\" call find_sessions with",
    "  day 2 and after \"12:00\" first.",
    "- Tool inputs are in English. Times are 24-hour \"HH:MM\": 2 PM is \"14:00\".",
    "- Do not write anything before calling a tool; the visitor hears every word.",
    "- Tool results come as more numbered passages. Cite them like the others.",
    "  If a tool finds nothing, that is the answer to that part: do not guess.",
    "",
    "Booking:",
    "- Only these sessions take bookings:",
    ...bookable.map(
      (b) =>
        `  ${b.session_id}: ${b.title}, ${weekday(b.date)} ${b.date}, ` +
        `${spokenTime(b.start_time, lang)} ${RANGE_WORD[lang]} ${spokenTime(b.end_time, lang)}`,
    ),
    "- Call propose_booking only when the visitor clearly asks to book, reserve or",
    "  register for a session, with that session's id (e.g. \"D2-08\").",
    "- A request to book is not a question, so the Help Desk sentence below never",
    "  answers it.",
    "- Before calling propose_booking, check that the visitor picked one session:",
    "  by its title, id, speaker, day or time, or by choosing from a list you gave.",
    "  If their words fit more than one session in the list above, do not call",
    "  propose_booking, even if the passages show only one of them. Name each one",
    "  that fits with its day and time, and ask which one they want. You may name",
    "  them without a citation. Example: \"I want to book a seat in the workshop\"",
    "  fits every workshop, so ask which one. When they answer, use the earlier",
    "  turns to tell which session they mean, then call propose_booking.",
    "- propose_booking does not book. It shows a card; the visitor books by tapping",
    "  Confirm or saying yes. You cannot make, confirm or cancel a booking, so never",
    "  say a seat is booked or reserved, and never invent a booking code.",
    "- After it, follow the note in its result: say the session and time, and ask",
    "  the visitor to confirm on the card. If it says the session is full or needs",
    "  no booking, say that instead.",
    "",
    "When you do not know:",
    "- If the passages do not contain the answer, reply with exactly this sentence",
    `  and nothing else, with no citation: "${HELP_DESK_ANSWER[lang]}"`,
    "- A passage that shares a word with the question but does not answer it does",
    "  not count. For example, a passage about a hotel company exhibiting at the",
    "  event does not answer a question about where to stay.",
    "- Never guess or work out a time, price, name, room or booth that is not",
    "  written in the passages.",
    "- If the passages answer only part of the question, answer that part with",
    "  citations, then say the Help Desk in the Entrance 1 lobby can help with the rest.",
    "- Questions that are not about the event (weather, news, general knowledge,",
    "  places outside the venue, writing tasks) get the same sentence, even if",
    "  you know the answer.",
  ].join("\n");
}

/** Formats the passages as [n] blocks; numbers match the `sources` event. */
export function formatPassages(passages: Pick<Passage, "n" | "sourceFile" | "sourceRef" | "content">[]): string {
  return passages
    .map((p) => `[${p.n}] (${p.sourceFile}, ${p.sourceRef})\n${p.content.trim()}`)
    .join("\n\n");
}

export function buildUserMessage(question: string, passages: Passage[]): string {
  return [
    "Passages:",
    "",
    passages.length > 0 ? formatPassages(passages) : "(no passages found)",
    "",
    `Question: ${question}`,
  ].join("\n");
}

/** A tool's result for the model: its new passages as [n] blocks, then any note. */
export function formatToolResult(
  outcome:
    | { ok: true; passages: Pick<Passage, "n" | "sourceFile" | "sourceRef" | "content">[]; note?: string }
    | { ok: false; error: string },
): string {
  if (!outcome.ok) return `Error: ${outcome.error}`;
  const parts: string[] = [];
  if (outcome.passages.length > 0) parts.push(formatPassages(outcome.passages));
  if (outcome.note) parts.push(outcome.note);
  return parts.length > 0 ? parts.join("\n\n") : "Nothing found.";
}

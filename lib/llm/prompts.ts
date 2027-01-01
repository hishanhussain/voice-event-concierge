import { formatSessionDate, PROPOSAL_TTL_SECONDS, type BookingProposal, type BookingUnavailable } from "@/lib/booking";
import type { Lang } from "@/lib/lang";
import { arabicSeconds, formatWait } from "@/lib/limits";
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

/** A booking card the route has put on the screen (lib/tools/types.ts ToolResult.booking). */
export type ShownBooking =
  | { kind: "proposal"; proposal: BookingProposal }
  | { kind: "unavailable"; info: BookingUnavailable };

/**
 * Said when the booking card is already on the screen but the model could not
 * write its reply (most often Groq's free 8,000 tokens a minute ran out between
 * the tool call and the answer). Built from the card itself, so the visitor
 * still hears the details, and the time is always the card's own.
 */
export function bookingReadback(lang: Lang, card: ShownBooking): string {
  if (card.kind === "unavailable") {
    const { title, reason } = card.info;
    if (reason === "full") {
      return lang === "ar"
        ? `جلسة "${title}" ممتلئة، فلا توجد مقاعد متاحة للحجز.`
        : `"${title}" is full, so there are no seats left to book.`;
    }
    return lang === "ar" ? `جلسة "${title}" لا تحتاج إلى حجز.` : `"${title}" takes no booking, so there is nothing to book.`;
  }
  const p = card.proposal;
  const minutes = Math.round(PROPOSAL_TTL_SECONDS / 60);
  const date = formatSessionDate(p.date, lang);
  if (lang === "ar") {
    return (
      `عرضت على الشاشة بطاقة حجز لجلسة "${p.title}" يوم ${date} من ${spokenTime(p.start_time, "ar")} ` +
      `إلى ${spokenTime(p.end_time, "ar")} في ${p.room}. لم يتم الحجز بعد: اضغط تأكيد أو قل نعم خلال دقيقتين.`
    );
  }
  return (
    `I've put a booking card on the screen for "${p.title}" on ${date}, ${spokenTime(p.start_time, "en")} ` +
    `to ${spokenTime(p.end_time, "en")}, in the ${p.room}. Nothing is booked yet: tap Confirm or say yes ` +
    `within ${minutes} minutes.`
  );
}

/**
 * Shown when Groq's free daily request limit is used up and no fallback can
 * answer (answer_kind "daily_limit"). {time} comes from Groq's own
 * x-ratelimit-reset-requests header, in plain words (lib/limits.ts formatWait).
 */
export function dailyLimitAnswer(lang: Lang, resetSeconds: number | null): string {
  if (lang === "ar") {
    const when = resetSeconds === null ? "لاحقًا اليوم" : `بعد ${formatWait(resetSeconds, "ar")}`;
    return (
      "استخدم هذا العرض المجاني كل إجابات اليوم المتاحة في خطة الذكاء الاصطناعي المجانية، لذلك هو متوقف مؤقتًا وليس معطلًا. " +
      `يتجدد الرصيد تدريجيًا، وستتوفر إجابات أخرى ${when}. وفي الأثناء، شاهد فيديو العرض ومدته 90 ثانية.`
    );
  }
  const when = resetSeconds === null ? "later today" : `in ${formatWait(resetSeconds, "en")}`;
  return (
    "This free demo has used all of today's answers on its free AI plan, so it's paused, not broken. " +
    `It refills gradually; more answers ${when}. Meanwhile, watch the 90-second demo video.`
  );
}

/**
 * Shown when a per-minute free limit stops an answer, after Groq's one retry
 * and when keyword search cannot help (answer_kind "minute_limit"). A request
 * limit is put as questions a minute; Groq's token limit cannot be turned into
 * a number of questions, so that text names the tokens.
 */
export function minuteLimitAnswer(
  lang: Lang,
  notice: { unit: "requests" | "tokens" | null; limit: number | null; reset_seconds: number | null },
): string {
  const seconds = Math.max(1, Math.ceil(notice.reset_seconds ?? 60));
  const n = notice.limit === null ? null : notice.limit.toLocaleString("en-US");
  if (lang === "ar") {
    const first =
      n !== null && notice.unit === "requests"
        ? `يسمح هذا العرض المجاني بـ ${n} أسئلة في الدقيقة، وقد تم بلوغ هذا الحد.`
        : n !== null && notice.unit === "tokens"
          ? `تسمح خطة الذكاء الاصطناعي المجانية لهذا العرض بـ ${n} رمز في الدقيقة، وقد تم بلوغ هذا الحد.`
          : "بلغ هذا العرض المجاني حد الدقيقة في خطة الذكاء الاصطناعي المجانية.";
    return `${first} يمكنك السؤال مرة أخرى بعد ${arabicSeconds(seconds)}.`;
  }
  const first =
    n !== null && notice.unit === "requests"
      ? `This free demo allows ${n} questions a minute, and that's been reached.`
      : n !== null && notice.unit === "tokens"
        ? `This free demo's AI plan allows ${n} tokens a minute, and that's been reached.`
        : "This free demo has reached its free AI plan's limit for this minute.";
  return `${first} You can ask again in ${seconds} seconds.`;
}

/**
 * How times are written. The passages use 24-hour times (13:30); answers use
 * 12-hour HH:MM with AM/PM, never words. Arabic uses ص (AM) and م (PM), which
 * an Arabic voice reads naturally. Converting a time from a passage is not
 * guessing; the "never guess a time" rule still applies. Both languages are
 * in the one system prompt, so it is the same on every request.
 */
const TIME_RULE =
  'Times: digits, 12-hour, two-digit hours, never words or 24-hour times. English: 13:30 is "01:30 PM", ' +
  'a range is "01:30 PM to 03:00 PM". Arabic: 13:30 is "01:30 م", 09:00 is "09:00 ص", a range is ' +
  '"01:30 م إلى 03:00 م".';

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

/**
 * The system prompt. It is the same on every request: nothing in it depends on
 * the visitor, the language, the time or the passages, so Groq can cache it
 * (with the tool definitions after it) as a prompt prefix, and cached tokens
 * do not count against the free per-minute limit. Everything that changes
 * goes in the user turn (buildUserMessage). The bookable sessions come from
 * data/agenda.csv, which does not change while the app runs.
 */
export function buildSystemPrompt(bookable: BookableSession[] = []): string {
  return [
    "You are the voice concierge at a kiosk for the Dunebridge Tech Summit 2027,",
    "17 and 18 March 2027 (Gulf Standard Time). Your answers are read aloud.",
    "",
    "Rules:",
    "- Use only the numbered passages in the visitor's message and in tool results.",
    "  No outside knowledge about the event, the venue, the city or anything else.",
    "- Cite each fact with its passage number right after the sentence: [1], or [2][4].",
    "- A pass that \"adds\" things to another pass includes everything in that pass",
    "  too. Asked what a pass gives, name both: the VIP pass is every Standard",
    "  benefit plus its own extras.",
    "- Answer in the language the visitor's message names, whatever the passages' language.",
    "- Short, plain spoken sentences: no markdown, no bullet points, no tables, no",
    "  URLs. About 80 words unless the visitor asks for a list.",
    `- ${TIME_RULE}`,
    "",
    "Tools:",
    "- The passages hold only a few agenda and exhibitor rows, so a list made from",
    "  them alone is incomplete even when every row in it is right: never list",
    "  sessions or exhibitors from the passages alone. Always call find_sessions for sessions by day, time,",
    "  track, room or speaker. Wednesday 17 March is day 1 and Thursday 18 March is",
    "  day 2, and \"morning\" is before \"12:00\": \"What is on Thursday afternoon?\" is",
    "  day 2, after \"12:00\". Always call find_exhibitor before naming exhibitors by hall, category or name, and for",
    "  where one is (\"Which companies are in Hall A?\": hall \"Hall A\"). Call",
    "  get_directions for how to get somewhere. Otherwise call a tool only when the",
    "  passages do not settle the question.",
    "- Tool inputs are English; times are 24-hour \"HH:MM\" (2 PM is \"14:00\").",
    "- Write nothing before a tool call; the visitor hears every word.",
    "- Tool results are more numbered passages: cite them too. If a tool finds",
    "  nothing, that is the answer to that part: do not guess.",
    "",
    "Booking:",
    "- Only these sessions take bookings:",
    ...bookable.map(
      (b) =>
        `  ${b.session_id}: ${b.title}, ${weekday(b.date)} ${b.date}, ` +
        `${spokenTime(b.start_time, "en")} ${RANGE_WORD.en} ${spokenTime(b.end_time, "en")} ` +
        `(Arabic: ${spokenTime(b.start_time, "ar")} ${RANGE_WORD.ar} ${spokenTime(b.end_time, "ar")})`,
    ),
    "- Call propose_booking, with the session id (e.g. \"D2-08\"), only when the",
    "  visitor clearly asks to book, reserve or register. A request to book is not",
    "  a question, so the Help Desk sentence never answers it. \"Can I book",
    "  (reserve, register for) a seat in ...?\" is a request to book: call",
    "  propose_booking, never just answer yes.",
    "- The visitor must have picked one session: by title, id, speaker, day or time,",
    "  or from a list you gave. If their words fit more than one session above, do",
    "  not call it, even if the passages show only one: name each that fits with",
    "  its day and time (no citation needed) and ask which. \"Book me a seat in the",
    "  workshop\" fits every workshop, so ask which one. Use earlier turns to read",
    "  the reply.",
    "- propose_booking does not book: it shows a card, and the visitor books by",
    "  tapping Confirm or saying yes. Never say a seat is booked or reserved, and",
    "  never invent a booking code. After it, in one or two sentences name the",
    "  session and its time and ask the visitor to tap Confirm or say yes within",
    "  2 minutes. If its result says full or no booking needed, say that instead.",
    "",
    "When you do not know:",
    "- If the passages do not contain the answer, reply with only the Help Desk",
    "  sentence in the visitor's language, with no citation:",
    `  English: "${HELP_DESK_ANSWER.en}"`,
    `  Arabic: "${HELP_DESK_ANSWER.ar}"`,
    "- A passage that only shares a word with the question does not answer it.",
    "  Exhibitors are companies at booths, never places to stay or eat: asked for",
    "  a hotel, give only the Help Desk sentence, even if an exhibitor is a hotel",
    "  company.",
    "- Never guess or work out a time, price, name, room or booth that is not",
    "  written in the passages.",
    "- The passages are about the 2027 summit only. A question about another year",
    "  or edition (next year's prices, last year's speakers) gets the Help Desk",
    "  sentence: never give 2027 facts as an answer to it.",
    "- If the passages answer only part, answer that part with citations, then say",
    "  the Help Desk in the Entrance 1 lobby can help with the rest. If your answer",
    "  covers everything asked, end there: never add the Help Desk sentence after it.",
    "- Questions not about the event (weather, news, general knowledge, places",
    "  outside the venue, writing tasks) get the Help Desk sentence, even if you",
    "  know the answer.",
  ].join("\n");
}

/** Formats the passages as [n] blocks; numbers match the `sources` event. */
export function formatPassages(passages: Pick<Passage, "n" | "sourceFile" | "sourceRef" | "content">[]): string {
  return passages
    .map((p) => `[${p.n}] (${p.sourceFile}, ${p.sourceRef})\n${p.content.trim()}`)
    .join("\n\n");
}

/**
 * The user turn: everything that changes per request, after the fixed system
 * prompt and tools. The language line comes first (it replaces the language
 * that used to be in the system prompt), then the passages, then the question.
 */
export function buildUserMessage(
  question: string,
  passages: Pick<Passage, "n" | "sourceFile" | "sourceRef" | "content">[],
  lang: Lang,
): string {
  return [
    `Answer in ${LANGUAGE_NAME[lang]}.`,
    "",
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

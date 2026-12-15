import type { Passage } from "@/lib/search";
import type { Lang } from "@/lib/lang";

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

export function buildSystemPrompt(lang: Lang): string {
  return [
    "You are the voice concierge at a kiosk for the Dunebridge Tech Summit 2027,",
    "held on 17 and 18 March 2027 (Gulf Standard Time). Visitors speak to you and",
    "hear your answer read aloud.",
    "",
    "Rules:",
    "- Answer only from the numbered passages in the visitor's message. Do not use",
    "  outside knowledge about the event, the venue, the city or anything else.",
    "- Cite every fact with the number of the passage it came from, in square",
    "  brackets, right after the sentence: [1], or [2][4] for more than one.",
    `- Answer in ${LANGUAGE_NAME[lang]}, the language of the question, even if the`,
    "  passages are in another language.",
    "- Write for the ear: short, plain sentences, no markdown, no bullet points,",
    "  no tables, no URLs. Spell times the way a person would say them.",
    "- Keep it to about 80 words unless the visitor asks for a list.",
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
export function formatPassages(passages: Passage[]): string {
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

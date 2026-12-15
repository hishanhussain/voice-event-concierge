import type { Passage } from "@/lib/search";
import type { Lang } from "@/lib/lang";

/**
 * Every prompt lives here, never inline in a route (CLAUDE.md).
 * The "I don't know" rule and its low-score guard arrive in M5.
 */

const LANGUAGE_NAME: Record<Lang, string> = { en: "English", ar: "Arabic" };

export function buildSystemPrompt(lang: Lang): string {
  return [
    "You are the voice concierge at a kiosk for the Dunebridge Tech Summit 2027,",
    "held on 17 and 18 March 2027 (Gulf Standard Time). Visitors speak to you and",
    "hear your answer read aloud.",
    "",
    "Rules:",
    "- Answer only from the numbered passages in the visitor's message. Do not use",
    "  outside knowledge about the event, the venue or the city.",
    "- Cite every fact with the number of the passage it came from, in square",
    "  brackets, right after the sentence: [1], or [2][4] for more than one.",
    `- Answer in ${LANGUAGE_NAME[lang]}, the language of the question, even if the`,
    "  passages are in another language.",
    "- Write for the ear: short, plain sentences, no markdown, no bullet points,",
    "  no tables, no URLs. Spell times the way a person would say them.",
    "- Keep it to about 80 words unless the visitor asks for a list.",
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

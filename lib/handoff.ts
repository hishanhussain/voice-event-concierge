import { z } from "zod";
import { detectLang, type Lang } from "@/lib/lang";

/**
 * Hand-off to a phone (M11). The kiosk shows a QR code of
 * `<site>/?q=<last question>&lang=<en|ar>`; the phone opens the chat and
 * asks that question again, so the visitor sees it answered with sources.
 *
 * Only the question text and its language go in the URL: no booking code, no
 * answer, no id, nothing about the visitor. A question that looks like it
 * holds contact details (an email address or a phone number) gets no QR code
 * at all, since a URL ends up in the phone's history and the network's logs.
 */

export const HANDOFF_QUESTION_PARAM = "q";
export const HANDOFF_LANG_PARAM = "lang";

/**
 * Longest URL put in a QR code. Arabic is about 6 URL characters per letter,
 * so this fits a question of roughly 140 Arabic or 800 English characters,
 * and the code stays easy to scan from a screen. Longer gets no QR code.
 */
export const MAX_HANDOFF_URL_CHARS = 900;

/** Same cap as /api/chat. */
const MAX_QUESTION_CHARS = 500;

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
/** Seven or more digits, allowing spaces, dots, dashes and brackets between them (Arabic-Indic digits too). */
const PHONE = /(?:\p{Nd}[\s.()-]*){7,}/u;

/** True if the text looks like it holds an email address or a phone number. */
export function looksPersonal(text: string): boolean {
  return EMAIL.test(text) || PHONE.test(text);
}

/** The phone link for a question, or null when it should not be handed off. */
export function handoffUrl(base: string, question: string, lang: Lang): string | null {
  const q = question.trim();
  if (q === "" || q.length > MAX_QUESTION_CHARS || looksPersonal(q)) return null;
  let url: URL;
  try {
    url = new URL("/", base);
  } catch {
    return null;
  }
  url.search = new URLSearchParams({ [HANDOFF_QUESTION_PARAM]: q, [HANDOFF_LANG_PARAM]: lang }).toString();
  const href = url.toString();
  return href.length <= MAX_HANDOFF_URL_CHARS ? href : null;
}

export type Handoff = { question: string; lang: Lang };

type SearchParams = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const handoffSchema = z.object({
  question: z.string().trim().min(1).max(MAX_QUESTION_CHARS),
  lang: z.enum(["en", "ar"]).optional(),
});

/** Reads `?q=&lang=` from a page's search params. Null when there is no usable question. */
export function readHandoff(params: SearchParams): Handoff | null {
  const parsed = handoffSchema.safeParse({
    question: first(params[HANDOFF_QUESTION_PARAM]),
    lang: first(params[HANDOFF_LANG_PARAM]),
  });
  if (!parsed.success || looksPersonal(parsed.data.question)) return null;
  const { question, lang } = parsed.data;
  return { question, lang: lang ?? detectLang(question) };
}

/** `?kiosk=1` (or `true`): the show-floor kiosk. */
export function readKioskFlag(params: SearchParams): boolean {
  const v = first(params.kiosk);
  return v === "1" || v === "true";
}

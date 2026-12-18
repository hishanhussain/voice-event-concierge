import "server-only";
import Groq from "groq-sdk";
import { z } from "zod";
import { detectLang, normalizeArabicLetters, stripArabicDiacritics, type Lang } from "@/lib/lang";
import { isGroqConnectionError } from "@/lib/llm/groq";
import { classifyHttpError, type LlmErrorKind } from "@/lib/llm/types";
import { retryOnNetworkError } from "@/lib/net";

/**
 * Speech to text with Groq Whisper (`whisper-large-v3-turbo`, free: about
 * 20 req/min and 2,000 req/day). `verbose_json` gives the detected language and
 * per-segment no-speech odds. The browser's Web Speech API is the fallback, and
 * it runs in the browser (lib/voice/webSpeech.ts), so there is no server switch.
 *
 * The kiosk only takes English and Arabic, but Whisper picks from about 100
 * languages and, on a short clip, sometimes picks wrong and writes the words in
 * that language's script: Gulf Arabic "متى الكلمة الختامية" came back as Hindi,
 * "मता अल्कलिमात अल्कितामियत". So when the text is in a script that is neither
 * Latin nor Arabic, the clip is transcribed again twice, in parallel, forced to
 * Arabic and to English, and the one Whisper is surer of wins (mean segment
 * avg_logprob). That costs two extra requests, only on those clips.
 *
 * Whisper also hears short Gulf Arabic phone clips as English (and writes a
 * translation) or as another language written in Latin letters (Icelandic,
 * Hindi: "Mata alkalimat..."). So every clip that comes
 * back English is transcribed once more, forced to Arabic, and the surer of
 * the two wins. The screen's language (`hint`) gets HINT_BONUS on its side,
 * and Arabic gets MISHEARD_AR_BONUS when Whisper named neither language. One extra request
 * on English clips only (about 0.2 s); Arabic clips still cost one.
 */

/**
 * Added to the score of the screen's language when English and Arabic are
 * compared (avg_logprob units). Uneven on purpose: every visitor starts on
 * English, so an English screen says little; switching to Arabic is a choice.
 *
 * Phone tests (debug_log, 18 Dec 2026), Arabic screen: «أين جناح Lumen
 * Displays؟» came back as English with the Arabic pass 0.15 behind (the brand
 * name drags Arabic down), and an English question came back as "Indonesian"
 * with its Arabic pass 0.72 behind. 0.5 sits between the two. Real English
 * elsewhere was 1.06 to 1.74 ahead. Tuned on a handful of clips: retune from
 * debug_log and the M12 eval audio.
 */
export const HINT_BONUS: Record<Lang, number> = { en: 0.1, ar: 0.5 };

/**
 * Added to Arabic when Whisper named neither English nor Arabic. English
 * speech comes back as "English" (phone tests, 18 Dec 2026: scores -0.11 to
 * -0.24, Arabic at least 1.0 behind). Gulf Arabic came back as Icelandic and
 * Hindi written in Latin letters ("Mata alkalimat..."), with the forced-Arabic
 * pass 0.07 to 0.19 behind; 0.3 turns those into Arabic and leaves real English
 * far ahead. Not added to the Arabic screen's bonus: Arabic gets the larger of
 * the two (both together turned an English question into Arabic). See
 * debug_log to retune.
 */
export const MISHEARD_AR_BONUS = 0.3;

/** True when Whisper named English or Arabic itself. */
function namedEnOrAr(detected: string | undefined): boolean {
  const name = detected?.trim().toLowerCase();
  return name === "english" || name === "en" || name === "arabic" || name === "ar";
}

/** Caps from CLAUDE.md. */
export const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 15;
/** The browser stops at 15 s; container timing can run a little over. */
const DURATION_TOLERANCE_S = 1;
const STT_TIMEOUT_MS = 20_000;

/** A segment this likely to be silence or noise is dropped (Whisper invents "Thank you." on silence). */
const NO_SPEECH_PROB = 0.6;

/** The verbose_json fields this file reads. Groq names the language in full ("English", "Arabic"). */
const verboseSchema = z.object({
  text: z.string(),
  language: z.string().optional(),
  duration: z.number().optional(),
  segments: z
    .array(z.object({ text: z.string(), no_speech_prob: z.number().optional(), avg_logprob: z.number().optional() }))
    .optional(),
});

export type SttResult = {
  text: string;
  lang: Lang;
  /** Whisper's own language name, for debugging. */
  detected: string | null;
  /** Set when the clip was transcribed again with a forced language and the two were compared. */
  rechecked: boolean;
  /** The compared scores (mean avg_logprob, hint bonus included), for debug_log. Null when not compared. */
  scores: Record<string, number> | null;
  durationS: number | null;
  ms: number;
};

export type SttErrorKind = LlmErrorKind | "too_long";

export class SttError extends Error {
  readonly kind: SttErrorKind;
  readonly status: number | undefined;
  constructor(kind: SttErrorKind, message: string, status?: number) {
    super(message);
    this.name = "SttError";
    this.kind = kind;
    this.status = status;
  }
}

/** The slice of the Groq client used here, so tests can pass a fake. */
export type GroqAudioClient = Pick<Groq, "audio">;

/**
 * Whisper's language name or code to ours. Anything else (Whisper sometimes
 * hears short Gulf Arabic as Persian or Urdu) is decided from the text.
 */
export function toLang(detected: string | undefined, text: string): Lang {
  const name = detected?.trim().toLowerCase();
  if (name === "arabic" || name === "ar") return "ar";
  if (name === "english" || name === "en") return "en";
  return detectLang(text, "en");
}

/** File extension Groq expects for a MediaRecorder MIME type (it reads the name). */
export function extensionFor(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const map: Record<string, string> = {
    "audio/webm": "webm",
    "video/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "m4a",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    "audio/flac": "flac",
  };
  return map[base] ?? "webm";
}

/** Letters that are neither Latin nor Arabic script: Devanagari, Cyrillic, Hebrew, CJK… */
const OTHER_SCRIPT_LETTER = /(?=\p{L})[^\p{Script=Latin}\p{Script=Arabic}]/u;

/** True when Whisper wrote the words in a script the kiosk cannot use: it misheard the language. */
export function needsRecheck(detected: string | undefined, text: string): boolean {
  const name = detected?.trim().toLowerCase();
  if (name === "arabic" || name === "ar" || name === "english" || name === "en") return false;
  return OTHER_SCRIPT_LETTER.test(text);
}

type Verbose = z.infer<typeof verboseSchema>;

/** How sure Whisper was: the mean avg_logprob of the speech segments (higher is surer). */
export function confidence(parsed: Verbose): number {
  const scores = (parsed.segments ?? [])
    .filter((s) => (s.no_speech_prob ?? 0) < NO_SPEECH_PROB)
    .map((s) => s.avg_logprob)
    .filter((x): x is number => typeof x === "number");
  return scores.length === 0 ? Number.NEGATIVE_INFINITY : scores.reduce((a, b) => a + b, 0) / scores.length;
}

function toSttError(err: unknown): SttError {
  const status =
    typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
      ? err.status
      : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return new SttError(classifyHttpError(status, message), message, status);
}

/** Joins the segments Whisper thinks hold speech. With no segments, the plain text. */
function spokenText(parsed: Verbose): string {
  if (!parsed.segments || parsed.segments.length === 0) return normalizeArabicLetters(stripArabicDiacritics(parsed.text)).trim();
  const text = parsed.segments
    .filter((s) => (s.no_speech_prob ?? 0) < NO_SPEECH_PROB)
    .map((s) => s.text.trim())
    .filter((s) => s !== "")
    .join(" ");
  return normalizeArabicLetters(stripArabicDiacritics(text)).trim();
}

/** True if the text has an Arabic letter: a forced-Arabic pass that wrote none heard no Arabic. */
const ARABIC_LETTER = /(?=\p{L})\p{Script=Arabic}/u;

export async function transcribe(
  audio: Blob,
  options: {
    apiKey: string;
    model: string;
    signal?: AbortSignal;
    client?: GroqAudioClient;
    /** The language on the screen: a small tie-break when English and Arabic are close. */
    hint?: Lang;
  },
): Promise<SttResult> {
  const client = options.client ?? new Groq({ apiKey: options.apiKey, maxRetries: 0, timeout: STT_TIMEOUT_MS });
  const file = new File([audio], `clip.${extensionFor(audio.type)}`, { type: audio.type || "audio/webm" });

  const call = async (language?: Lang): Promise<Verbose> => {
    let raw: unknown;
    try {
      raw = await retryOnNetworkError(
        () =>
          client.audio.transcriptions.create(
            {
              model: options.model,
              file,
              response_format: "verbose_json",
              temperature: 0,
              ...(language ? { language } : {}),
            },
            { signal: options.signal },
          ),
        { signal: options.signal, isRetryable: isGroqConnectionError },
      );
    } catch (err) {
      throw toSttError(err);
    }
    const parsed = verboseSchema.safeParse(raw);
    if (!parsed.success) throw new SttError("other", "unexpected transcription response");
    const durationS = parsed.data.duration;
    if (durationS !== undefined && durationS > MAX_AUDIO_SECONDS + DURATION_TOLERANCE_S) {
      throw new SttError("too_long", `clip is ${durationS.toFixed(1)} s, over ${MAX_AUDIO_SECONDS} s`);
    }
    return parsed.data;
  };

  const started = performance.now();
  const first = await call();
  const firstText = spokenText(first);
  let chosen: { parsed: Verbose; text: string; lang: Lang } = {
    parsed: first,
    text: firstText,
    lang: toLang(first.language, firstText),
  };
  let rechecked = false;
  let scores: Record<string, number> | null = null;
  // A guess of any other language on an English/Arabic kiosk is nearly always misheard Arabic.
  const misheard = !namedEnOrAr(first.language);
  const bonus = (lang: Lang) =>
    lang === "ar"
      ? Math.max(options.hint === "ar" ? HINT_BONUS.ar : 0, misheard ? MISHEARD_AR_BONUS : 0)
      : options.hint === "en"
        ? HINT_BONUS.en
        : 0;
  const score = (lang: Lang, parsed: Verbose) => confidence(parsed) + bonus(lang);

  if (needsRecheck(first.language, firstText)) {
    const tries = await Promise.allSettled((["ar", "en"] as const).map(async (lang) => ({ lang, parsed: await call(lang) })));
    const ok = tries.flatMap((t) => (t.status === "fulfilled" ? [t.value] : []));
    const best = ok.sort((a, b) => score(b.lang, b.parsed) - score(a.lang, a.parsed))[0];
    if (best) {
      chosen = { parsed: best.parsed, text: spokenText(best.parsed), lang: best.lang };
      rechecked = true;
    }
    scores = Object.fromEntries(ok.map((x) => [x.lang, score(x.lang, x.parsed)]));
    // Language names and scores only: never the visitor's words (CLAUDE.md).
    console.info(
      `/api/stt: Whisper guessed ${first.language ?? "?"}; rechecked`,
      ok.map((x) => `${x.lang}=${score(x.lang, x.parsed).toFixed(3)}`).join(" "),
      best ? `-> ${best.lang}` : "-> both failed, kept the first guess",
    );
  } else if (chosen.lang === "en") {
    // Possibly Arabic heard as English (and translated) or as another language
    // written in Latin letters: try it as Arabic and keep the surer one.
    let ar: Verbose | null = null;
    try {
      ar = await call("ar");
    } catch (err) {
      // Keep the English result; a limit on this second request must not lose the question.
      console.info("/api/stt: Arabic recheck failed:", err instanceof SttError ? err.kind : "error");
    }
    if (ar) {
      const arText = spokenText(ar);
      const enScore = score("en", chosen.parsed);
      const arScore = ARABIC_LETTER.test(arText) ? score("ar", ar) : Number.NEGATIVE_INFINITY;
      rechecked = true;
      scores = { en: enScore, ar: arScore };
      if (arScore > enScore) chosen = { parsed: ar, text: arText, lang: "ar" };
      // Language names and scores only: never the visitor's words (CLAUDE.md).
      console.info(
        `/api/stt: Whisper heard ${first.language ?? "?"}; hint=${options.hint ?? "-"}`,
        `en=${enScore.toFixed(3)} ar=${arScore.toFixed(3)} -> ${chosen.lang}`,
      );
    }
  }

  return {
    text: chosen.text,
    lang: chosen.lang,
    detected: first.language ?? null,
    rechecked,
    scores,
    durationS: chosen.parsed.duration ?? null,
    ms: Math.round(performance.now() - started),
  };
}

import type { Lang } from "@/lib/lang";

/**
 * Fallback speech to text with the browser's own SpeechRecognition (Chrome
 * and Edge; Safari partly; not Firefox). Used when /api/stt fails or hits a
 * limit. It is free, but it cannot detect the language: it listens in the
 * UI language, en-US or ar-AE. It also cannot transcribe a recorded clip, so
 * after a failed /api/stt the visitor is asked to say the question again.
 *
 * Chrome sends the audio to Google's speech service, so it needs internet.
 */

export const WEB_SPEECH_LOCALES: Record<Lang, "en-US" | "ar-AE"> = { en: "en-US", ar: "ar-AE" };

/** Same cap as a recorded clip (CLAUDE.md). */
export const WEB_SPEECH_MAX_MS = 15_000;

/** The part of the SpeechRecognition interface used here (not in TypeScript's DOM types). */
type RecognitionEvent = { resultIndex: number; results: SpeechRecognitionResultList };
type RecognitionErrorEvent = { error: string; message?: string };
type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: RecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
type RecognitionCtor = new () => Recognition;

export function getRecognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isWebSpeechSupported(): boolean {
  return getRecognitionCtor() !== null;
}

export type WebSpeechErrorKind = "unsupported" | "denied" | "network" | "failed";

export class WebSpeechError extends Error {
  readonly kind: WebSpeechErrorKind;
  constructor(kind: WebSpeechErrorKind, message: string) {
    super(message);
    this.name = "WebSpeechError";
    this.kind = kind;
  }
}

/** Maps SpeechRecognition error codes. "no-speech" and "aborted" are not errors here. */
export function toWebSpeechError(code: string): WebSpeechError | null {
  switch (code) {
    case "no-speech":
    case "aborted":
      return null;
    case "not-allowed":
    case "service-not-allowed":
    case "audio-capture":
      return new WebSpeechError("denied", code);
    case "network":
      return new WebSpeechError("network", code);
    default:
      return new WebSpeechError("failed", code);
  }
}

export type Listening = {
  /** Stop listening and keep what was heard. */
  stop: () => void;
  /** Stop and drop it; `result` resolves with null. */
  cancel: () => void;
  /** The final transcript ("" if nothing was heard), or null if cancelled. */
  result: Promise<string | null>;
};

/**
 * Listens for one question. Ends by itself after a pause (continuous=false),
 * after WEB_SPEECH_MAX_MS, or on stop(). Interim text goes to onInterim so the
 * input box can show it as it comes.
 */
export function listen(options: {
  lang: Lang;
  onInterim?: (text: string) => void;
  maxMs?: number;
  ctor?: RecognitionCtor | null;
}): Listening {
  const Ctor = options.ctor === undefined ? getRecognitionCtor() : options.ctor;
  if (!Ctor) {
    return {
      stop: () => {},
      cancel: () => {},
      result: Promise.reject(new WebSpeechError("unsupported", "SpeechRecognition is not available")),
    };
  }

  const recognition = new Ctor();
  recognition.lang = WEB_SPEECH_LOCALES[options.lang];
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  let finalText = "";
  let interimText = "";
  let cancelled = false;
  let error: WebSpeechError | null = null;

  const result = new Promise<string | null>((resolve, reject) => {
    recognition.onresult = (e) => {
      interimText = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = r?.[0]?.transcript ?? "";
        if (r?.isFinal) finalText += text;
        else interimText += text;
      }
      options.onInterim?.((finalText + interimText).trim());
    };
    recognition.onerror = (e) => {
      error ??= toWebSpeechError(e.error);
    };
    recognition.onend = () => {
      clearTimeout(cap);
      if (cancelled) resolve(null);
      else if (error) reject(error);
      // A stop() before Chrome marked the words final still keeps them.
      else resolve((finalText || interimText).trim());
    };
  });

  const cap = setTimeout(() => recognition.stop(), options.maxMs ?? WEB_SPEECH_MAX_MS);
  try {
    recognition.start();
  } catch (err) {
    clearTimeout(cap);
    return {
      stop: () => {},
      cancel: () => {},
      result: Promise.reject(new WebSpeechError("failed", err instanceof Error ? err.message : String(err))),
    };
  }

  return {
    stop: () => recognition.stop(),
    cancel: () => {
      cancelled = true;
      recognition.abort();
    },
    result,
  };
}

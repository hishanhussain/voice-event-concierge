import "server-only";
import Groq from "groq-sdk";
import type { Lang } from "@/lib/lang";
import { isGroqConnectionError } from "@/lib/llm/groq";
import { classifyHttpError, type LlmErrorKind } from "@/lib/llm/types";
import { retryOnNetworkError } from "@/lib/net";
import { splitForTts, ORPHEUS_MAX_CHARS } from "@/lib/voice/sentences";

/**
 * Text to speech with Groq Orpheus (free: about 100 requests a day, 200
 * characters per request, WAV only). The optional voice path: TTS_PROVIDER
 * picks browser speechSynthesis or this, and the browser also comes here for a
 * language it has no voice for (lib/voice/speak.ts).
 *
 * Longer text is cut into ≤200-character pieces (splitForTts), each piece is
 * one Orpheus request, and the WAVs are joined into one file.
 *
 * Orpheus needs its model terms accepted once in the Groq console; until then
 * Groq answers 400 with "model_terms_required", reported here as "terms".
 */

/** Voices per model. "lulwa" is Groq's own Saudi Arabic quick-start voice. */
export const ORPHEUS_VOICES: Record<Lang, string> = { en: "autumn", ar: "lulwa" };

const TTS_TIMEOUT_MS = 20_000;

export type TtsErrorKind = LlmErrorKind | "terms";

export class TtsError extends Error {
  readonly kind: TtsErrorKind;
  readonly status: number | undefined;
  constructor(kind: TtsErrorKind, message: string, status?: number) {
    super(message);
    this.name = "TtsError";
    this.kind = kind;
    this.status = status;
  }
}

export type GroqSpeechClient = Pick<Groq, "audio">;

function toTtsError(err: unknown): TtsError {
  const status =
    typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
      ? err.status
      : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (/model_terms_required|terms/i.test(message) && status === 400) return new TtsError("terms", message, status);
  return new TtsError(classifyHttpError(status, message), message, status);
}

// ---------------------------------------------------------------------------
// WAV

type Wav = { fmt: Uint8Array; data: Uint8Array };

function ascii(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + 4));
}

/**
 * Reads the fmt and data chunks of a RIFF/WAVE file. A streamed WAV may give
 * its data size as 0 or 0xFFFFFFFF; then the data runs to the end of the file.
 */
export function parseWav(bytes: Uint8Array): Wav {
  if (bytes.length < 12 || ascii(bytes, 0) !== "RIFF" || ascii(bytes, 8) !== "WAVE") {
    throw new TtsError("other", "not a WAV file");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let fmt: Uint8Array | null = null;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = ascii(bytes, at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "data") {
      if (!fmt) break;
      const end = size === 0 || size === 0xffffffff || body + size > bytes.length ? bytes.length : body + size;
      return { fmt, data: bytes.subarray(body, end) };
    }
    if (id === "fmt ") fmt = bytes.subarray(body, body + size);
    at = body + size + (size % 2); // chunks are padded to an even size
  }
  throw new TtsError("other", "WAV file has no fmt or data chunk");
}

/** Joins WAV files of the same format into one (one fmt chunk, the data back to back). */
export function concatWav(files: Uint8Array[]): Uint8Array {
  const first = files[0];
  if (!first) throw new TtsError("other", "no audio to join");
  if (files.length === 1) return first;
  const parsed = files.map(parseWav);
  const fmt = parsed[0]!.fmt;
  for (const wav of parsed) {
    if (wav.fmt.length !== fmt.length || wav.fmt.some((b, i) => b !== fmt[i])) {
      throw new TtsError("other", "WAV pieces have different formats");
    }
  }
  const dataSize = parsed.reduce((n, w) => n + w.data.length, 0);
  const out = new Uint8Array(12 + 8 + fmt.length + 8 + dataSize);
  const view = new DataView(out.buffer);
  const write = (at: number, s: string) => [...s].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, out.length - 8, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, fmt.length, true);
  out.set(fmt, 20);
  let at = 20 + fmt.length;
  write(at, "data");
  view.setUint32(at + 4, dataSize, true);
  at += 8;
  for (const wav of parsed) {
    out.set(wav.data, at);
    at += wav.data.length;
  }
  return out;
}

// ---------------------------------------------------------------------------

/**
 * Speaks `text` with the Orpheus model for its language and returns one WAV.
 * Pieces are requested one after another, not in parallel, to stay gentle on
 * the per-minute limit.
 */
export async function synthesize(
  text: string,
  lang: Lang,
  options: { apiKey: string; models: Record<Lang, string>; signal?: AbortSignal; client?: GroqSpeechClient },
): Promise<{ wav: Uint8Array; pieces: number; ms: number }> {
  const pieces = splitForTts(text, ORPHEUS_MAX_CHARS);
  if (pieces.length === 0) throw new TtsError("other", "nothing to say");
  const client = options.client ?? new Groq({ apiKey: options.apiKey, maxRetries: 0, timeout: TTS_TIMEOUT_MS });

  const started = performance.now();
  const files: Uint8Array[] = [];
  for (const input of pieces) {
    try {
      const res = await retryOnNetworkError(
        () =>
          client.audio.speech.create(
            { model: options.models[lang], voice: ORPHEUS_VOICES[lang], input, response_format: "wav" },
            { signal: options.signal },
          ),
        { signal: options.signal, isRetryable: isGroqConnectionError },
      );
      files.push(new Uint8Array(await res.arrayBuffer()));
    } catch (err) {
      throw err instanceof TtsError ? err : toTtsError(err);
    }
  }
  return { wav: concatWav(files), pieces: pieces.length, ms: Math.round(performance.now() - started) };
}

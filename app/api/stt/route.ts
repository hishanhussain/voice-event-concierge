import "server-only";
import { z } from "zod";
import { getEnv, type Env } from "@/lib/env";
import { checkRateLimit } from "@/lib/ratelimit";
import { writeDebugLog } from "@/lib/debugLog";
import { MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS, SttError, transcribe } from "@/lib/stt";

/**
 * POST /api/stt  multipart/form-data: audio (the clip), duration_ms (optional, as recorded),
 *                lang (optional, en | ar: the screen language, a tie-break only)
 *
 *   200 { text, lang, ms }    lang is "en" or "ar"; ms is the Groq Whisper call time,
 *                             which the kiosk sends on to /api/chat as stt_ms.
 *                             text is "" when Whisper heard no speech.
 *   4xx/5xx { error, code }   code: invalid | too_large | too_long | rate_limited |
 *                             billing | not_configured | failed
 *
 * Any failure except invalid, too_large and too_long makes the kiosk switch to
 * the browser's Web Speech API (lib/voice/webSpeech.ts).
 *
 * Caps (CLAUDE.md): 2 MB and 15 s per clip, 10 requests a minute per IP. The
 * size is checked from Content-Length before the body is read, and again on
 * the file. Nothing is logged here: the audio and the transcript are never
 * stored, and stt_ms reaches request_log through /api/chat.
 */

export type SttErrorCode =
  | "invalid"
  | "too_large"
  | "too_long"
  | "rate_limited"
  | "billing"
  | "not_configured"
  | "failed";

/** Room for the multipart boundaries and the duration field around the file. */
const FORM_OVERHEAD_BYTES = 16 * 1024;
const DURATION_TOLERANCE_MS = 1_000;

const fieldsSchema = z.object({
  duration_ms: z.coerce
    .number()
    .int()
    .min(0)
    .max(MAX_AUDIO_SECONDS * 1_000 + DURATION_TOLERANCE_MS, `clip is over ${MAX_AUDIO_SECONDS} s`)
    .optional(),
  /** The screen's language, a tie-break for Whisper's language guess. Anything else is ignored. */
  lang: z.enum(["en", "ar"]).optional().catch(undefined),
});

function fail(status: number, code: SttErrorCode, error: string): Response {
  return Response.json({ error, code }, { status });
}

function isAudioType(type: string): boolean {
  // Chrome and Firefox record audio/webm or audio/ogg, Safari audio/mp4; some report video/webm.
  return type === "" || type.startsWith("audio/") || type.startsWith("video/webm");
}

export async function POST(request: Request): Promise<Response> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_AUDIO_BYTES + FORM_OVERHEAD_BYTES) {
    return fail(413, "too_large", `audio is over ${MAX_AUDIO_BYTES / 1024 / 1024} MB`);
  }

  let env: Env;
  try {
    env = getEnv();
  } catch (err) {
    console.error(err);
    return fail(500, "not_configured", "speech to text is not configured");
  }

  if (!(await checkRateLimit("stt", request))) {
    return fail(429, "rate_limited", "too many requests, please wait a moment");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(400, "invalid", "body must be multipart/form-data with an audio field");
  }
  const audio = form.get("audio");
  if (!(audio instanceof Blob)) return fail(400, "invalid", "audio: a file is required");
  if (audio.size === 0) return fail(400, "invalid", "audio: the file is empty");
  // Content-Length can be missing (chunked upload), so the file is checked too.
  if (audio.size > MAX_AUDIO_BYTES) {
    return fail(413, "too_large", `audio is over ${MAX_AUDIO_BYTES / 1024 / 1024} MB`);
  }
  if (!isAudioType(audio.type)) return fail(400, "invalid", `audio: unsupported type ${audio.type}`);

  const fields = fieldsSchema.safeParse({
    duration_ms: form.get("duration_ms") ?? undefined,
    lang: form.get("lang") ?? undefined,
  });
  if (!fields.success) {
    const issue = fields.error.issues[0];
    const tooLong = issue?.code === "too_big";
    return fail(tooLong ? 413 : 400, tooLong ? "too_long" : "invalid", `duration_ms: ${issue?.message ?? "invalid"}`);
  }

  try {
    const result = await transcribe(audio, {
      apiKey: env.GROQ_API_KEY,
      model: env.GROQ_STT_MODEL,
      signal: request.signal,
      hint: fields.data.lang,
    });
    // Test only (DEBUG_LOG=1, never production): what was heard and why.
    await writeDebugLog({
      kind: "stt",
      lang: result.lang,
      heard: result.text,
      detected: result.detected,
      hint: fields.data.lang ?? null,
      scores: result.scores,
      stt_ms: result.ms,
    });
    return Response.json({ text: result.text, lang: result.lang, ms: result.ms });
  } catch (err) {
    if (!(err instanceof SttError)) {
      console.error("/api/stt failed:", err);
      return fail(502, "failed", "speech to text failed");
    }
    console.error(`/api/stt ${err.kind}${err.status ? ` ${err.status}` : ""}:`, err.message.slice(0, 300));
    switch (err.kind) {
      case "too_long":
        return fail(413, "too_long", err.message);
      case "rate_limit":
        return fail(429, "rate_limited", "the speech service is at its free limit");
      case "billing":
        // No-spend rule: never work around this. The kiosk falls back to the
        // browser's own speech recognition; the developer sees this log line.
        return fail(402, "billing", "the speech service reported a billing or quota error");
      case "auth":
        return fail(500, "not_configured", "the speech service rejected the API key");
      default:
        return fail(502, "failed", "speech to text failed");
    }
  }
}

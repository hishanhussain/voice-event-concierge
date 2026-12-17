import "server-only";
import { z } from "zod";
import { getEnv, type Env } from "@/lib/env";
import { checkRateLimit } from "@/lib/ratelimit";
import { synthesize, TtsError } from "@/lib/tts";
import { cleanForSpeech, stripCitations } from "@/lib/voice/sentences";

/**
 * POST /api/tts  { text, lang }
 *
 *   200 audio/wav             the text spoken by the Orpheus model for `lang`
 *                             (GROQ_TTS_EN_MODEL / GROQ_TTS_AR_MODEL)
 *   4xx/5xx { error, code }   code: invalid | rate_limited | billing | not_configured | failed
 *
 * The kiosk sends one or a few sentences at a time (at most 200 characters
 * when it can). Longer text is cut into ≤200-character pieces on the server,
 * one Orpheus request each, and returned as one WAV. [n] markers are removed
 * here too, in case a caller forgot.
 *
 * Any error makes the kiosk speak with the browser instead (lib/voice/speak.ts).
 * Caps: 400 characters of text, 10 requests a minute per IP (CLAUDE.md).
 * Nothing is logged: the text is part of an answer, not needed in request_log.
 */

const MAX_TTS_CHARS = 400;
const MAX_BODY_BYTES = 4_000;

export type TtsErrorCode = "invalid" | "rate_limited" | "billing" | "not_configured" | "failed";

const bodySchema = z.object({
  text: z.string().trim().min(1, "text is empty").max(MAX_TTS_CHARS, `text is over ${MAX_TTS_CHARS} characters`),
  lang: z.enum(["en", "ar"]),
});

function fail(status: number, code: TtsErrorCode, error: string): Response {
  return Response.json({ error, code }, { status });
}

export async function POST(request: Request): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail(413, "invalid", "body is too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail(400, "invalid", "body must be JSON");
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return fail(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }
  const text = cleanForSpeech(stripCitations(parsed.data.text));
  if (text === "") return fail(400, "invalid", "text has nothing to say");

  let env: Env;
  try {
    env = getEnv();
  } catch (err) {
    console.error(err);
    return fail(500, "not_configured", "text to speech is not configured");
  }

  if (!(await checkRateLimit("tts", request))) {
    return fail(429, "rate_limited", "too many requests, please wait a moment");
  }

  try {
    const { wav } = await synthesize(text, parsed.data.lang, {
      apiKey: env.GROQ_API_KEY,
      models: { en: env.GROQ_TTS_EN_MODEL, ar: env.GROQ_TTS_AR_MODEL },
      signal: request.signal,
    });
    return new Response(wav as Uint8Array<ArrayBuffer>, {
      headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store", "Content-Length": String(wav.length) },
    });
  } catch (err) {
    if (!(err instanceof TtsError)) {
      console.error("/api/tts failed:", err);
      return fail(502, "failed", "text to speech failed");
    }
    console.error(`/api/tts ${err.kind}${err.status ? ` ${err.status}` : ""}:`, err.message.slice(0, 300));
    switch (err.kind) {
      case "rate_limit":
        return fail(429, "rate_limited", "the voice service is at its free limit");
      case "billing":
        // No-spend rule: never work around this. The kiosk speaks with the browser.
        return fail(402, "billing", "the voice service reported a billing or quota error");
      case "auth":
        return fail(500, "not_configured", "the voice service rejected the API key");
      case "terms":
        return fail(403, "not_configured", "accept the Orpheus model terms in the Groq console first");
      default:
        return fail(502, "failed", "text to speech failed");
    }
  }
}

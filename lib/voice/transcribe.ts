import { z } from "zod";
import type { RecordedClip } from "@/lib/voice/recorder";

/**
 * Browser side of /api/stt: sends a recorded clip and says what to do next.
 * Failures that the browser's own speech recognition can get around (limits,
 * the service down or not configured, no network) come back with
 * `fallback: true`; problems with the clip itself do not.
 */

const okSchema = z.object({ text: z.string(), lang: z.enum(["en", "ar"]), ms: z.number() });
const errorSchema = z.object({ code: z.string() });

/** Codes from app/api/stt/route.ts that Web Speech cannot help with. */
const CLIP_PROBLEMS = new Set(["invalid", "too_large", "too_long"]);

export type TranscribeResult =
  | { ok: true; text: string; lang: "en" | "ar"; ms: number }
  | { ok: false; code: string; fallback: boolean };

export async function postClip(
  clip: RecordedClip,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch; lang?: "en" | "ar" } = {},
): Promise<TranscribeResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const form = new FormData();
  form.append("audio", clip.blob, "clip");
  form.append("duration_ms", String(clip.durationMs));
  // The screen's language: only a tie-break, Whisper still detects the language.
  if (options.lang) form.append("lang", options.lang);

  let res: Response;
  try {
    res = await doFetch("/api/stt", { method: "POST", body: form, signal: options.signal });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return { ok: false, code: "network", fallback: true };
  }
  const json: unknown = await res.json().catch(() => null);
  if (res.ok) {
    const ok = okSchema.safeParse(json);
    if (ok.success) return { ok: true, ...ok.data };
    return { ok: false, code: "failed", fallback: true };
  }
  const code = errorSchema.safeParse(json).data?.code ?? "failed";
  return { ok: false, code, fallback: !CLIP_PROBLEMS.has(code) };
}

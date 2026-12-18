import { describe, expect, it, vi } from "vitest";
import { levelFromSamples, pickMimeType, type RecordedClip } from "@/lib/voice/recorder";
import { postClip } from "@/lib/voice/transcribe";
import { listen, toWebSpeechError, WEB_SPEECH_LOCALES } from "@/lib/voice/webSpeech";

describe("recorder helpers", () => {
  it("prefers Opus in WebM, then falls back to what the browser supports", () => {
    expect(pickMimeType(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickMimeType((t) => t === "audio/mp4")).toBe("audio/mp4"); // Safari
    expect(pickMimeType(() => false)).toBe(""); // browser default
  });

  it("turns silence into 0, loud input into 1, and speech in between", () => {
    expect(levelFromSamples(new Float32Array(512))).toBe(0);
    expect(levelFromSamples(new Float32Array(512).fill(0.9))).toBe(1);
    const speech = levelFromSamples(new Float32Array(512).fill(0.05)); // about -26 dBFS
    expect(speech).toBeGreaterThan(0.3);
    expect(speech).toBeLessThan(1);
    expect(levelFromSamples(new Float32Array(512).fill(0.001))).toBeCloseTo(0, 5); // -60 dBFS: room noise
  });
});

describe("postClip", () => {
  const clip: RecordedClip = {
    blob: new Blob([new Uint8Array(10)], { type: "audio/webm" }),
    mimeType: "audio/webm",
    durationMs: 2_400,
    heardSpeech: true,
    reason: "stopped",
  };
  const reply = (status: number, body: unknown) => vi.fn(async () => Response.json(body, { status }));

  it("posts the clip and its duration as form data", async () => {
    const fetchImpl = reply(200, { text: "Hi", lang: "en", ms: 310 });
    const res = await postClip(clip, { fetchImpl });
    expect(res).toEqual({ ok: true, text: "Hi", lang: "en", ms: 310 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/stt");
    const form = init.body as FormData;
    expect(form.get("audio")).toBeInstanceOf(Blob);
    expect(form.get("duration_ms")).toBe("2400");
    expect(form.get("lang")).toBeNull(); // only sent when the kiosk passes the screen language
  });

  it.each(["rate_limited", "billing", "not_configured", "failed"])("falls back to Web Speech on %s", async (code) => {
    const res = await postClip(clip, { fetchImpl: reply(500, { error: "x", code }) });
    expect(res).toEqual({ ok: false, code, fallback: true });
  });

  it("falls back when the network is down", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await postClip(clip, { fetchImpl })).toEqual({ ok: false, code: "network", fallback: true });
  });

  it.each(["too_long", "too_large", "invalid"])("does not fall back on a clip problem (%s)", async (code) => {
    const res = await postClip(clip, { fetchImpl: reply(413, { error: "x", code }) });
    expect(res).toMatchObject({ ok: false, fallback: false });
  });
});

describe("webSpeech", () => {
  it("listens in en-US or ar-AE", () => {
    expect(WEB_SPEECH_LOCALES).toEqual({ en: "en-US", ar: "ar-AE" });
  });

  it("treats no-speech and aborted as no error, and maps the rest", () => {
    expect(toWebSpeechError("no-speech")).toBeNull();
    expect(toWebSpeechError("aborted")).toBeNull();
    expect(toWebSpeechError("not-allowed")?.kind).toBe("denied");
    expect(toWebSpeechError("network")?.kind).toBe("network");
    expect(toWebSpeechError("language-not-supported")?.kind).toBe("failed");
  });

  /** A stand-in for SpeechRecognition that the test drives by hand. */
  function fakeRecognition() {
    const instances: FakeRecognition[] = [];
    class FakeRecognition {
      lang = "";
      continuous = true;
      interimResults = false;
      maxAlternatives = 0;
      onresult: ((e: { resultIndex: number; results: SpeechRecognitionResultList }) => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      started = false;
      constructor() {
        instances.push(this);
      }
      start() {
        this.started = true;
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onerror?.({ error: "aborted" });
        this.onend?.();
      }
      emit(parts: Array<{ text: string; final: boolean }>) {
        const results = parts.map((p) => Object.assign([{ transcript: p.text, confidence: 0.9 }], { isFinal: p.final }));
        this.onresult?.({ resultIndex: 0, results: results as unknown as SpeechRecognitionResultList });
      }
    }
    return { ctor: FakeRecognition, instances };
  }

  it("listens once in the UI language, passes interim text on, and resolves with the final text", async () => {
    const { ctor, instances } = fakeRecognition();
    const interim: string[] = [];
    const session = listen({ lang: "ar", ctor, onInterim: (t) => interim.push(t) });
    const rec = instances[0]!;
    expect(rec).toMatchObject({ lang: "ar-AE", continuous: false, interimResults: true, started: true });

    rec.emit([{ text: "متى", final: false }]);
    rec.emit([{ text: "متى الكلمة الختامية", final: true }]);
    rec.stop();

    expect(await session.result).toBe("متى الكلمة الختامية");
    expect(interim).toEqual(["متى", "متى الكلمة الختامية"]);
  });

  it("resolves null when cancelled and rejects when the mic is blocked", async () => {
    const a = fakeRecognition();
    const cancelled = listen({ lang: "en", ctor: a.ctor });
    cancelled.cancel();
    expect(await cancelled.result).toBeNull();

    const b = fakeRecognition();
    const blocked = listen({ lang: "en", ctor: b.ctor });
    b.instances[0]!.onerror?.({ error: "not-allowed" });
    b.instances[0]!.onend?.();
    await expect(blocked.result).rejects.toMatchObject({ kind: "denied" });
  });

  it("rejects as unsupported when the browser has no SpeechRecognition (Firefox)", async () => {
    await expect(listen({ lang: "en", ctor: null }).result).rejects.toMatchObject({ kind: "unsupported" });
  });
});

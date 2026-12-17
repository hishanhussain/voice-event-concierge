/**
 * Push-to-talk recording in the browser with MediaRecorder.
 *
 * - Opus in WebM when the browser has it (Chrome, Edge, Firefox), else the
 *   first type it supports (Safari: audio/mp4). Mono at 32 kbit/s, so a
 *   15-second clip is about 60 KB, far under the 2 MB cap.
 * - Stops by itself at MAX_RECORDING_MS (15 s).
 * - Reports a 0..1 input level about 60 times a second for the level ring,
 *   from an AnalyserNode on the same stream. Nothing is sent anywhere here.
 * - Can stop by itself after a pause, once speech was heard (tap-to-talk).
 */

export const MAX_RECORDING_MS = 15_000;
/** Shorter than this is a mis-tap, not a question. */
export const MIN_RECORDING_MS = 400;

/** Preferred first. "" in the result means "let the browser choose". */
export const RECORDER_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
] as const;

/** Level (0..1) above which the input counts as speech. About -45 dBFS. */
export const SPEECH_LEVEL = 0.3;

export type StopReason = "stopped" | "max_length" | "silence";

export type RecordedClip = {
  blob: Blob;
  mimeType: string;
  durationMs: number;
  /** False when the level never reached SPEECH_LEVEL: nothing worth sending. */
  heardSpeech: boolean;
  reason: StopReason;
};

export type RecorderErrorKind = "unsupported" | "denied" | "no_mic" | "failed";

export class RecorderError extends Error {
  readonly kind: RecorderErrorKind;
  constructor(kind: RecorderErrorKind, message: string) {
    super(message);
    this.name = "RecorderError";
    this.kind = kind;
  }
}

export type Recording = {
  /** Ends the recording; `result` resolves with the clip. */
  stop: () => void;
  /** Ends it and throws the audio away; `result` resolves with null. */
  cancel: () => void;
  /** Turns on (or off, with null) stopping after this many ms of quiet once speech was heard. */
  setStopOnSilence: (ms: number | null) => void;
  result: Promise<RecordedClip | null>;
};

export type RecorderOptions = {
  maxMs?: number;
  stopOnSilenceMs?: number | null;
  onLevel?: (level: number) => void;
};

export function pickMimeType(
  isSupported: (type: string) => boolean = (t) => MediaRecorder.isTypeSupported(t),
): string {
  return RECORDER_MIME_TYPES.find((t) => isSupported(t)) ?? "";
}

/** RMS of a frame (-1..1 samples) to a 0..1 level on a -60..-10 dBFS scale. */
export function levelFromSamples(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db + 60) / 50));
}

export function isRecordingSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}

function toRecorderError(err: unknown): RecorderError {
  const name = err instanceof DOMException ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  if (name === "NotAllowedError" || name === "SecurityError") return new RecorderError("denied", message);
  if (name === "NotFoundError" || name === "OverconstrainedError") return new RecorderError("no_mic", message);
  return new RecorderError("failed", message);
}

/** Asks for the mic (the first time the browser shows its prompt) and starts recording. */
export async function startRecording(options: RecorderOptions = {}): Promise<Recording> {
  if (!isRecordingSupported()) throw new RecorderError("unsupported", "MediaRecorder is not available");
  const maxMs = options.maxMs ?? MAX_RECORDING_MS;
  let stopOnSilenceMs = options.stopOnSilenceMs ?? null;

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    throw toRecorderError(err);
  }

  const mimeType = pickMimeType();
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 32_000,
    });
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    throw toRecorderError(err);
  }

  // Level meter. If Web Audio fails, recording still works, just without the ring.
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  try {
    audioCtx = new AudioContext();
    void audioCtx.resume();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
  } catch {
    audioCtx = null;
    analyser = null;
  }

  const chunks: Blob[] = [];
  const startedAt = performance.now();
  let reason: StopReason = "stopped";
  let cancelled = false;
  let heardSpeech = analyser === null; // no meter: let the server decide
  let quietSince: number | null = null;
  let smoothed = 0;
  let frame = 0;

  const cleanup = () => {
    cancelAnimationFrame(frame);
    clearTimeout(capTimer);
    stream.getTracks().forEach((t) => t.stop());
    void audioCtx?.close().catch(() => {});
    options.onLevel?.(0);
  };

  const end = (why: StopReason) => {
    if (recorder.state === "inactive") return;
    reason = why;
    recorder.stop();
  };

  // Defined before anything can call cleanup (which clears it): onstop runs only after start().
  const capTimer = setTimeout(() => end("max_length"), maxMs);

  const result = new Promise<RecordedClip | null>((resolve, reject) => {
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => {
      cleanup();
      if (cancelled) {
        resolve(null);
        return;
      }
      const type = recorder.mimeType || mimeType || chunks[0]?.type || "audio/webm";
      resolve({
        blob: new Blob(chunks, { type }),
        mimeType: type,
        durationMs: Math.round(performance.now() - startedAt),
        heardSpeech,
        reason,
      });
    };
    recorder.onerror = (e) => {
      cleanup();
      reject(new RecorderError("failed", e instanceof ErrorEvent ? e.message : "recording failed"));
    };
  });


  if (analyser) {
    const samples = new Float32Array(analyser.fftSize);
    const tick = () => {
      if (recorder.state === "inactive" || !analyser) return;
      analyser.getFloatTimeDomainData(samples);
      const level = levelFromSamples(samples);
      // Rise at once, fall slowly, so the ring does not flicker between syllables.
      smoothed = Math.max(level, smoothed * 0.85);
      options.onLevel?.(smoothed);

      const now = performance.now();
      if (level >= SPEECH_LEVEL) {
        heardSpeech = true;
        quietSince = null;
      } else if (heardSpeech) {
        quietSince ??= now;
        if (stopOnSilenceMs !== null && now - quietSince >= stopOnSilenceMs) {
          end("silence");
          return;
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }

  // A timeslice, so a clip cut short still has its data.
  recorder.start(250);

  return {
    stop: () => end("stopped"),
    cancel: () => {
      cancelled = true;
      if (recorder.state === "inactive") cleanup();
      else recorder.stop();
    },
    setStopOnSilence: (ms) => {
      stopOnSilenceMs = ms;
      quietSince = null;
    },
    result,
  };
}

"use client";

import { useEffect, useRef, useState } from "react";
import type { Lang } from "@/lib/lang";
import { UI_TEXT } from "@/lib/ui-text";
import {
  isRecordingSupported,
  MIN_RECORDING_MS,
  RecorderError,
  startRecording,
  type RecordedClip,
  type Recording,
} from "@/lib/voice/recorder";
import { postClip, type TranscribeResult } from "@/lib/voice/transcribe";
import { isWebSpeechSupported, listen, WebSpeechError, type Listening } from "@/lib/voice/webSpeech";

/** A press longer than this is hold-to-talk (release sends); shorter is a tap. */
const HOLD_MS = 350;
/** Tap-to-talk sends after this much quiet once the visitor has spoken. */
const SILENCE_MS = 1_300;
/**
 * When Groq is out of reach for a while (a free limit, billing, no key), use the
 * browser's recognition for this long before trying Groq again. Any other
 * failure falls back for that one question only: Web Speech cannot detect the
 * language, so Whisper should get every chance.
 */
const BROWSER_FALLBACK_MS = 2 * 60_000;
const LASTING_FAILURES = new Set(["rate_limited", "billing", "not_configured"]);

type Phase = "idle" | "starting" | "recording" | "transcribing" | "listening";
type Mode = "hold" | "tap";
type Notice = "noSpeech" | "sayAgain" | "tooLong" | "micBlocked" | "noMic" | "unavailable";

export type VoiceTranscript = {
  text: string;
  /** Whisper's detected language; null from Web Speech, which only knows the UI language. */
  lang: Lang | null;
  /** The Whisper call time from /api/stt, logged by /api/chat as stt_ms. Null from Web Speech. */
  sttMs: number | null;
  via: "groq" | "browser";
};

type Props = {
  /** UI language: labels, and the locale Web Speech listens in. */
  lang: Lang;
  onTranscript: (t: VoiceTranscript) => void;
  /** Words as Web Speech hears them, for the input box. */
  onInterim?: (text: string) => void;
  onStart?: () => void;
  /** One line for the visitor about what the mic is doing; null when there is nothing to say. */
  onStatus?: (text: string | null) => void;
  /** True from the press until the words are sent or it gives up (the idle reset waits meanwhile). */
  onActiveChange?: (active: boolean) => void;
  /** "lg" on the attract screen. */
  size?: "md" | "lg";
  /** True while a free per-minute limit counts down: the button cannot start listening. */
  disabled?: boolean;
};

/** `?stt=browser` in the URL skips Groq, to test the fallback without touching keys. */
function browserForced(): boolean {
  return new URLSearchParams(window.location.search).get("stt") === "browser";
}

/**
 * Push-to-talk. Hold the button and speak, let go to send. Or tap once and
 * speak: it sends after a short pause. Tapping again while it listens or
 * works cancels. Stops by itself at 15 seconds. The ring grows with the input
 * level so the visitor can see the kiosk hears them.
 *
 * The clip goes to /api/stt (Groq Whisper). If that fails or hits a limit, the
 * button switches to the browser's own recognition for a while and asks the
 * visitor to say the question again.
 */
export function MicButton({
  lang,
  onTranscript,
  onInterim,
  onStart,
  onStatus,
  onActiveChange,
  size = "md",
  disabled = false,
}: Props) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [mode, setMode] = useState<Mode>("hold");

  const phaseRef = useRef<Phase>("idle");
  const gen = useRef(0);
  const pointerDown = useRef(false);
  const pressAt = useRef(0);
  const recording = useRef<Recording | null>(null);
  const listening = useRef<Listening | null>(null);
  const request = useRef<AbortController | null>(null);
  const browserUntil = useRef(0);
  const ringRef = useRef<HTMLSpanElement>(null);

  const text = UI_TEXT[lang].voice;

  function statusFor(p: Phase, m: Mode, notice: Notice | null): string | null {
    const t = UI_TEXT[lang].voice;
    if (p === "recording") return m === "tap" ? t.recordingTap : t.recording;
    if (p === "listening") return notice === "sayAgain" ? `${t.sayAgain} ${t.listening}` : t.listening;
    if (p === "transcribing") return t.transcribing;
    if (p === "starting") return null;
    return notice ? t[notice] : null;
  }

  function go(p: Phase, options: { mode?: Mode; notice?: Notice | null } = {}) {
    if ((p === "idle") !== (phaseRef.current === "idle")) onActiveChange?.(p !== "idle");
    phaseRef.current = p;
    setPhase(p);
    const m = options.mode ?? mode;
    if (options.mode) setMode(options.mode);
    onStatus?.(statusFor(p, m, options.notice ?? null));
  }

  function setLevel(level: number) {
    const ring = ringRef.current;
    if (!ring) return;
    ring.style.transform = `scale(${1 + level * 0.55})`;
    ring.style.opacity = level <= 0 ? "0" : String(0.25 + level * 0.6);
  }

  function cancelAll() {
    gen.current++;
    recording.current?.cancel();
    recording.current = null;
    listening.current?.cancel();
    listening.current = null;
    request.current?.abort();
    request.current = null;
    setLevel(0);
  }

  // Unmounting mid-recording (the idle reset, the attract screen closing) cancels and reports idle.
  const onActiveChangeRef = useRef(onActiveChange);
  useEffect(() => {
    onActiveChangeRef.current = onActiveChange;
  }, [onActiveChange]);
  useEffect(
    () => () => {
      gen.current++;
      recording.current?.cancel();
      listening.current?.cancel();
      request.current?.abort();
      if (phaseRef.current !== "idle") onActiveChangeRef.current?.(false);
    },
    [],
  );

  async function startListening(myGen: number, notice: Notice | null) {
    if (!isWebSpeechSupported()) {
      go("idle", { notice: "unavailable" });
      return;
    }
    const session = listen({ lang, onInterim });
    listening.current = session;
    go("listening", { mode: pointerDown.current ? "hold" : "tap", notice });
    let heard: string | null;
    try {
      heard = await session.result;
    } catch (err) {
      if (gen.current !== myGen) return;
      listening.current = null;
      const denied = err instanceof WebSpeechError && err.kind === "denied";
      go("idle", { notice: denied ? "micBlocked" : "unavailable" });
      return;
    }
    if (gen.current !== myGen || heard === null) return;
    listening.current = null;
    if (heard === "") {
      go("idle", { notice: "noSpeech" });
      return;
    }
    go("idle");
    onTranscript({ text: heard, lang: null, sttMs: null, via: "browser" });
  }

  async function begin() {
    const myGen = ++gen.current;
    onStart?.();
    const useBrowser = browserForced() || Date.now() < browserUntil.current || !isRecordingSupported();
    if (useBrowser) {
      await startListening(myGen, null);
      return;
    }

    go("starting");
    let rec: Recording;
    try {
      rec = await startRecording({ onLevel: setLevel, stopOnSilenceMs: pointerDown.current ? null : SILENCE_MS });
    } catch (err) {
      if (gen.current !== myGen) return;
      const kind = err instanceof RecorderError ? err.kind : "failed";
      if (kind === "denied") go("idle", { notice: "micBlocked" });
      else if (kind === "no_mic") go("idle", { notice: "noMic" });
      else await startListening(myGen, null);
      return;
    }
    if (gen.current !== myGen) {
      rec.cancel();
      return;
    }
    recording.current = rec;
    // Let go while the mic was opening (e.g. at the permission prompt): it is a tap.
    if (!pointerDown.current) rec.setStopOnSilence(SILENCE_MS);
    go("recording", { mode: pointerDown.current ? "hold" : "tap" });

    let clip: RecordedClip | null;
    try {
      clip = await rec.result;
    } catch {
      if (gen.current === myGen) go("idle", { notice: "unavailable" });
      return;
    }
    recording.current = null;
    if (gen.current !== myGen || clip === null) return;
    if (clip.durationMs < MIN_RECORDING_MS || !clip.heardSpeech) {
      go("idle", { notice: "noSpeech" });
      return;
    }

    go("transcribing");
    const controller = new AbortController();
    request.current = controller;
    let res: TranscribeResult;
    try {
      res = await postClip(clip, { signal: controller.signal, lang });
    } catch {
      return; // aborted by a cancel
    }
    request.current = null;
    if (gen.current !== myGen) return;

    if (res.ok) {
      if (res.text === "") {
        go("idle", { notice: "noSpeech" });
        return;
      }
      go("idle");
      onTranscript({ text: res.text, lang: res.lang, sttMs: res.ms, via: "groq" });
    } else if (res.fallback) {
      if (LASTING_FAILURES.has(res.code)) browserUntil.current = Date.now() + BROWSER_FALLBACK_MS;
      await startListening(myGen, "sayAgain");
    } else {
      go("idle", { notice: res.code === "too_long" || res.code === "too_large" ? "tooLong" : "unavailable" });
    }
  }

  /** Releasing after a long press sends; after a short one it keeps listening (tap mode). */
  function release() {
    if (!pointerDown.current) return;
    pointerDown.current = false;
    const held = performance.now() - pressAt.current;
    const p = phaseRef.current;
    if (held >= HOLD_MS) {
      if (p === "recording") recording.current?.stop();
      else if (p === "listening") listening.current?.stop();
      // Still "starting": begin() sees the button is up and treats it as a tap.
    } else if (p === "recording") {
      recording.current?.setStopOnSilence(SILENCE_MS);
      go("recording", { mode: "tap" });
    } else if (p === "listening") {
      go("listening", { mode: "tap" });
    }
  }

  function press() {
    if (phaseRef.current === "idle") {
      pointerDown.current = true;
      pressAt.current = performance.now();
      void begin();
    } else {
      // Tapping again cancels whatever is going on.
      pointerDown.current = false;
      cancelAll();
      go("idle");
    }
  }

  const active = phase !== "idle";
  const icon = size === "lg" ? "size-14" : "size-7";
  const label = phase === "idle" || phase === "starting" ? text.start : `${text.cancel}: ${statusFor(phase, mode, null) ?? ""}`;

  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      // Only an idle button is disabled, so a recording that already started can still finish or cancel.
      disabled={disabled && !active}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        press();
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onKeyDown={(e) => {
        if (e.key === "Escape" && active) {
          cancelAll();
          go("idle");
          return;
        }
        if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
          e.preventDefault();
          press();
          release(); // the keyboard is always a tap
        }
      }}
      onContextMenu={(e) => e.preventDefault()}
      className={`relative flex ${size === "lg" ? "size-28 ring-4 ring-white portrait:size-36" : "size-14"} shrink-0 touch-none select-none items-center justify-center rounded-full text-white transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${
        phase === "recording" || phase === "listening"
          ? "bg-rose-700"
          : phase === "transcribing"
            ? "bg-stone-500"
            : "bg-teal-800 hover:bg-teal-900 active:bg-teal-950 disabled:bg-stone-300 disabled:text-stone-500"
      }`}
    >
      {/* Level ring: scaled by setLevel from the recorder, no React render per frame. */}
      <span
        ref={ringRef}
        aria-hidden
        className="pointer-events-none absolute inset-0 rounded-full bg-rose-500 transition-transform duration-75"
        style={{ transform: "scale(1)", opacity: 0 }}
      />
      {phase === "listening" && (
        <span aria-hidden className="pointer-events-none absolute inset-0 animate-ping rounded-full bg-rose-500 opacity-40" />
      )}
      {phase === "transcribing" ? (
        <svg aria-hidden viewBox="0 0 24 24" className={`relative animate-spin ${icon}`} fill="none">
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.35" strokeWidth="3" />
          <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
        </svg>
      ) : phase === "recording" || phase === "listening" ? (
        <svg aria-hidden viewBox="0 0 24 24" className={`relative ${size === "lg" ? "size-12" : "size-6"}`} fill="currentColor">
          <rect x="6" y="6" width="12" height="12" rx="2" />
        </svg>
      ) : (
        <svg aria-hidden viewBox="0 0 24 24" className={`relative ${icon}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </svg>
      )}
    </button>
  );
}

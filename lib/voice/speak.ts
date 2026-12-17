import type { Lang } from "@/lib/lang";
import { ORPHEUS_MAX_CHARS } from "@/lib/voice/sentences";

/**
 * The kiosk's voice (M10): a queue that speaks finished sentences in order, in
 * the visitor's language, and stops at once on cancel() (a tap on the screen
 * or a press on the mic).
 *
 * Two ways to speak, chosen per sentence:
 * - browser: speechSynthesis, free and instant. The voice is picked per
 *   language by pickVoice (docs/voices.md: Edge on Windows has natural ar-AE
 *   voices; Chrome on Windows has no Arabic voice at all).
 * - orpheus: /api/tts (Groq Orpheus, ~100 requests a day, 200 chars each),
 *   which returns a WAV per piece. Queued sentences are packed into one
 *   request up to 200 characters, and the next piece is fetched while the
 *   current one plays.
 *
 * `mode` is TTS_PROVIDER. In browser mode, a language with no browser voice
 * (Arabic in Chrome) goes to Orpheus, so Arabic answers still get an Arabic
 * voice. When Orpheus answers with a limit or billing error, it is left alone
 * for ORPHEUS_COOLDOWN_MS and the browser speaks instead; with no browser
 * voice either, that sentence is not spoken (the text is still on screen).
 *
 * iPhone and iPad (Safari, and every browser there) stay silent until the
 * page has made a sound inside a tap. Answers are spoken later, when the
 * stream arrives, so the kiosk calls unlock() on the first tap: a silent
 * utterance for speechSynthesis and a silent clip on the one audio element
 * that Orpheus pieces then play through.
 */

export type TtsMode = "browser" | "orpheus";

/** BCP 47 locale per language: Gulf Arabic first, as at the venue. */
export const SPEECH_LOCALES: Record<Lang, string> = { en: "en-US", ar: "ar-AE" };

/** After a limit or billing error from /api/tts, use the browser for this long. */
export const ORPHEUS_COOLDOWN_MS = 2 * 60_000;

/**
 * Voices to prefer, by name, best first (from docs/voices.md). Anything else
 * is ranked by pickVoice's rules.
 */
const PREFERRED_VOICES: Record<Lang, RegExp[]> = {
  ar: [/Hamdan.*United Arab Emirates/i, /Fatima.*United Arab Emirates/i, /Zariyah/i],
  en: [/Microsoft (Ava|Andrew|Emma|Brian).*Natural/i, /Google US English/i, /Microsoft (Aria|Jenny|Guy).*Natural/i],
};

/** The parts of SpeechSynthesisVoice used here, so tests can pass plain objects. */
export type VoiceLike = Pick<SpeechSynthesisVoice, "name" | "lang" | "localService" | "default">;

function langOf(voice: VoiceLike): string {
  return voice.lang.replace("_", "-").toLowerCase();
}

/**
 * The best voice for a language, or null when the browser has none for it.
 * Order: a preferred name; then same language and region (ar-AE, en-US);
 * then "Natural" / "Online" / Google network voices, which sound far better
 * than the old local ones; then any voice of that language.
 */
export function pickVoice<V extends VoiceLike>(voices: readonly V[], lang: Lang): V | null {
  const locale = SPEECH_LOCALES[lang].toLowerCase();
  const candidates = voices.filter((v) => langOf(v).split("-")[0] === lang);
  if (candidates.length === 0) return null;
  for (const pattern of PREFERRED_VOICES[lang]) {
    const found = candidates.find((v) => pattern.test(v.name));
    if (found) return found;
  }
  const score = (v: V) =>
    (langOf(v) === locale ? 4 : 0) +
    (/natural|online|google/i.test(v.name) ? 2 : 0) +
    (v.default ? 1 : 0);
  return [...candidates].sort((a, b) => score(b) - score(a))[0] ?? null;
}

export type SpeakOptions = {
  /**
   * Called when this text starts to sound (for first_audio_ms and the
   * on-screen caption), with the text now being spoken: this sentence, or the
   * whole Orpheus piece it was packed into.
   */
  onStart?: (spokenText: string) => void;
};

export type Speaker = {
  /** Call inside a tap or click: lets iOS play the voice later. Does nothing after the first time. */
  unlock(): void;
  /** Queues one sentence. Cleaned text only: no [n] markers (lib/voice/sentences.ts). */
  enqueue(text: string, lang: Lang, options?: SpeakOptions): void;
  /** Stops at once and drops everything queued. */
  cancel(): void;
  isSpeaking(): boolean;
  /** Stops and lets go of the browser's speech events. */
  dispose(): void;
};

type Item = { text: string; lang: Lang; onStart?: (spokenText: string) => void };
type Batch = { items: Item[]; text: string; lang: Lang };
type Prefetch = { batch: Batch; audio: Promise<Blob | null>; controller: AbortController };

export type SpeakerOptions = {
  mode: TtsMode;
  /** Fires when speech starts and when the queue runs dry or is cancelled. */
  onSpeakingChange?: (speaking: boolean) => void;
  /** For tests; default window.speechSynthesis. */
  synth?: SpeechSynthesis | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

/** A tenth of a second of silence as a WAV data: URL (8 kHz, 8-bit mono), for unlocking audio on iOS. */
export function silentWavDataUrl(samples = 800): string {
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8000, true); // sample rate
  view.setUint32(28, 8000, true); // byte rate
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, samples, true);
  bytes.fill(128, 44); // 8-bit silence is the midpoint
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:audio/wav;base64,${btoa(binary)}`;
}

/** Packs the queued sentences at the front that share a language into one ≤200-char request. */
function takeBatch(queue: Item[]): Batch | null {
  const first = queue.shift();
  if (!first) return null;
  const items = [first];
  let text = first.text;
  while (queue[0] && queue[0].lang === first.lang && text.length + 1 + queue[0].text.length <= ORPHEUS_MAX_CHARS) {
    const next = queue.shift() as Item;
    items.push(next);
    text = `${text} ${next.text}`;
  }
  return { items, text, lang: first.lang };
}

export function createSpeaker(options: SpeakerOptions): Speaker {
  const synth =
    options.synth !== undefined ? options.synth : typeof window !== "undefined" ? (window.speechSynthesis ?? null) : null;
  const doFetch = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const now = options.now ?? Date.now;

  let queue: Item[] = [];
  let busy = false;
  let speaking = false;
  /** Bumped on cancel: callbacks from an older generation do nothing. */
  let gen = 0;
  let orpheusUntil = 0;
  let voices: SpeechSynthesisVoice[] = synth?.getVoices() ?? [];
  let utterance: SpeechSynthesisUtterance | null = null; // kept so Chrome does not drop its events
  /** The piece playing now, on sharedAudio. */
  let audio: HTMLAudioElement | null = null;
  /** One element for every Orpheus piece: iOS unlocks audio per element. */
  let sharedAudio: HTMLAudioElement | null = null;
  let unlocked = false;
  let audioUrl: string | null = null;
  let prefetch: Prefetch | null = null;
  /** The /api/tts request for the piece about to play. */
  let inflight: AbortController | null = null;
  const warned = new Set<Lang>();

  const onVoices = () => {
    voices = synth?.getVoices() ?? [];
  };
  synth?.addEventListener?.("voiceschanged", onVoices);

  function setSpeaking(value: boolean) {
    if (speaking === value) return;
    speaking = value;
    options.onSpeakingChange?.(value);
  }

  function orpheusUsable(): boolean {
    return now() >= orpheusUntil && typeof Audio !== "undefined";
  }

  function voiceFor(lang: Lang): SpeechSynthesisVoice | null {
    if (voices.length === 0) voices = synth?.getVoices() ?? [];
    return pickVoice(voices, lang);
  }

  function shouldUseOrpheus(lang: Lang): boolean {
    if (!orpheusUsable()) return false;
    return options.mode === "orpheus" || (synth !== null && voiceFor(lang) === null);
  }

  function startAll(items: Item[], text: string) {
    setSpeaking(true);
    for (const item of items) item.onStart?.(text);
  }

  function finished(myGen: number) {
    if (myGen !== gen) return;
    busy = false;
    utterance = null;
    releaseAudio();
    pump();
  }

  function releaseAudio() {
    if (audio) {
      audio.onplaying = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio = null;
    }
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      audioUrl = null;
    }
  }

  function speakWithBrowser(items: Item[], text: string, lang: Lang, myGen: number) {
    const voice = voiceFor(lang);
    if (!synth || !voice) {
      if (!warned.has(lang)) {
        warned.add(lang);
        console.warn(`speak: no ${SPEECH_LOCALES[lang]} voice in this browser and Orpheus is unavailable; showing text only`);
      }
      finished(myGen);
      return;
    }
    const u = new SpeechSynthesisUtterance(text);
    u.lang = voice.lang || SPEECH_LOCALES[lang];
    u.voice = voice;
    u.onstart = () => {
      if (myGen === gen) startAll(items, text);
    };
    u.onend = () => finished(myGen);
    u.onerror = () => finished(myGen);
    utterance = u;
    synth.speak(u);
  }

  /** null means "speak it another way": limit, billing, network or a bad answer. */
  async function fetchWav(batch: Batch, signal: AbortSignal): Promise<Blob | null> {
    try {
      const res = await doFetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: batch.text, lang: batch.lang }),
        signal,
      });
      if (!res.ok) {
        // Limits, billing and a missing key last a while: let the browser speak for now.
        if ([402, 403, 429, 500, 503].includes(res.status)) orpheusUntil = now() + ORPHEUS_COOLDOWN_MS;
        return null;
      }
      const blob = await res.blob();
      return blob.size > 0 ? blob : null;
    } catch {
      return null;
    }
  }

  function startPrefetch() {
    const lang = queue[0]?.lang;
    if (prefetch || lang === undefined || !shouldUseOrpheus(lang)) return;
    const batch = takeBatch(queue);
    if (!batch) return;
    const controller = new AbortController();
    prefetch = { batch, controller, audio: fetchWav(batch, controller.signal) };
  }

  async function speakWithOrpheus(batch: Batch, wav: Promise<Blob | null>, myGen: number) {
    const blob = await wav;
    if (myGen !== gen) return;
    if (!blob) {
      speakWithBrowser(batch.items, batch.text, batch.lang, myGen);
      return;
    }
    const url = URL.createObjectURL(blob);
    sharedAudio ??= new Audio();
    const el = sharedAudio;
    el.src = url;
    audio = el;
    audioUrl = url;
    el.onplaying = () => {
      if (myGen !== gen) return;
      startAll(batch.items, batch.text);
      startPrefetch(); // fetch the next piece while this one plays
    };
    el.onended = () => finished(myGen);
    el.onerror = () => finished(myGen);
    el.play().catch(() => finished(myGen));
  }

  function pump() {
    if (busy) return;
    const myGen = gen;
    if (prefetch) {
      const { batch, audio: wav } = prefetch;
      inflight = prefetch.controller;
      prefetch = null;
      busy = true;
      void speakWithOrpheus(batch, wav, myGen);
      return;
    }
    const lang = queue[0]?.lang;
    if (lang === undefined) {
      setSpeaking(false);
      return;
    }
    busy = true;
    if (shouldUseOrpheus(lang)) {
      const batch = takeBatch(queue) as Batch;
      inflight = new AbortController();
      void speakWithOrpheus(batch, fetchWav(batch, inflight.signal), myGen);
      return;
    }
    // The browser speaks one sentence per utterance: Chrome cuts off long ones.
    const item = queue.shift() as Item;
    speakWithBrowser([item], item.text, item.lang, myGen);
  }

  function cancel() {
    gen++;
    queue = [];
    busy = false;
    prefetch?.controller.abort();
    prefetch = null;
    inflight?.abort();
    inflight = null;
    if (utterance) {
      // Chrome can still fire onend for the cancelled utterance; it must not start the next one.
      utterance.onstart = null;
      utterance.onend = null;
      utterance.onerror = null;
      utterance = null;
    }
    releaseAudio();
    synth?.cancel();
    setSpeaking(false);
  }

  function unlock() {
    // While something is playing, the page can already make sound; try again on a later tap.
    if (unlocked || speaking || busy) return;
    unlocked = true;
    if (synth && typeof SpeechSynthesisUtterance !== "undefined") {
      const u = new SpeechSynthesisUtterance(" ");
      u.volume = 0;
      synth.speak(u);
    }
    if (typeof Audio !== "undefined") {
      sharedAudio ??= new Audio();
      sharedAudio.src = silentWavDataUrl();
      sharedAudio.play().catch(() => {});
    }
  }

  return {
    unlock,
    enqueue(text, lang, opts) {
      const clean = text.trim();
      if (clean === "") return;
      queue.push({ text: clean, lang, onStart: opts?.onStart });
      pump();
    },
    cancel,
    isSpeaking: () => speaking || busy || queue.length > 0,
    dispose() {
      cancel();
      synth?.removeEventListener?.("voiceschanged", onVoices);
    },
  };
}

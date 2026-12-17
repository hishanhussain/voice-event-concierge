import { describe, expect, it, vi } from "vitest";
import { createSpeaker, pickVoice, silentWavDataUrl, type VoiceLike } from "@/lib/voice/speak";

const v = (name: string, lang: string, extra: Partial<VoiceLike> = {}): VoiceLike => ({
  name,
  lang,
  localService: false,
  default: false,
  ...extra,
});

/** What Edge on Windows lists (docs/voices.md), plus some English voices. */
const EDGE = [
  v("Microsoft David - English (United States)", "en-US", { localService: true, default: true }),
  v("Microsoft Aria Online (Natural) - English (United States)", "en-US"),
  v("Microsoft Zariyah Online (Natural) - Arabic (Saudi Arabia)", "ar-SA"),
  v("Microsoft Fatima Online (Natural) - Arabic (United Arab Emirates)", "ar-AE"),
  v("Microsoft Hamdan Online (Natural) - Arabic (United Arab Emirates)", "ar-AE"),
];

/** Chrome on Windows with no Arabic speech pack: no Arabic voice at all. */
const CHROME = [
  v("Google US English", "en-US"),
  v("Google UK English Female", "en-GB"),
  v("Microsoft David - English (United States)", "en-US", { localService: true, default: true }),
];

describe("pickVoice", () => {
  it("picks the preferred Gulf Arabic voice in Edge", () => {
    expect(pickVoice(EDGE, "ar")?.name).toMatch(/Hamdan/);
  });

  it("prefers a natural English voice over the old local default", () => {
    expect(pickVoice(EDGE, "en")?.name).toMatch(/Aria Online/);
    expect(pickVoice(CHROME, "en")?.name).toBe("Google US English");
  });

  it("returns null for Arabic in Chrome, so Orpheus speaks it instead", () => {
    expect(pickVoice(CHROME, "ar")).toBeNull();
  });

  it("falls back to any voice of the language, by region and quality", () => {
    const voices = [v("Maged", "ar-SA", { localService: true }), v("Laila", "ar_AE", { localService: true })];
    expect(pickVoice(voices, "ar")?.name).toBe("Laila");
  });
});

describe("unlock (iOS Safari)", () => {
  function setup() {
    const spoken: { text: string; volume: number }[] = [];
    const synth = {
      speak: vi.fn((u: { text: string; volume: number }) => spoken.push({ text: u.text, volume: u.volume })),
      cancel: vi.fn(),
      getVoices: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        volume = 1;
        constructor(public text: string) {}
      },
    );
    const played: string[] = [];
    vi.stubGlobal(
      "Audio",
      class {
        src = "";
        play() {
          played.push(this.src);
          return Promise.resolve();
        }
        pause() {}
        removeAttribute() {}
      },
    );
    const speaker = createSpeaker({ mode: "browser", synth: synth as unknown as SpeechSynthesis });
    return { speaker, synth, spoken, played };
  }

  it("speaks one silent utterance and plays one silent clip, once", () => {
    const { speaker, synth, spoken, played } = setup();
    speaker.unlock();
    speaker.unlock();
    expect(synth.speak).toHaveBeenCalledTimes(1);
    expect(spoken[0]).toEqual({ text: " ", volume: 0 });
    expect(played).toHaveLength(1);
    expect(played[0]).toMatch(/^data:audio\/wav;base64,/);
  });

  it("builds a valid silent WAV", () => {
    const url = silentWavDataUrl(800);
    const bytes = Uint8Array.from(atob(url.split(",")[1] as string), (c) => c.charCodeAt(0));
    expect(bytes.length).toBe(844);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe("WAVE");
    expect(new Set(bytes.slice(44))).toEqual(new Set([128]));
  });
});

import { describe, expect, it } from "vitest";
import { pickVoice, type VoiceLike } from "@/lib/voice/speak";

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

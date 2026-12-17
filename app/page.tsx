import { Kiosk } from "@/components/Kiosk";
import { getEnv } from "@/lib/env";
import type { TtsMode } from "@/lib/voice/speak";

/** TTS_PROVIDER, read on the server. Browser speech if the env is not set up yet. */
function ttsMode(): TtsMode {
  try {
    return getEnv().TTS_PROVIDER;
  } catch {
    return "browser";
  }
}

// The kiosk screen. Everything interactive lives in the Kiosk client component;
// the page only passes down which voice to use.
export default function KioskPage() {
  return <Kiosk ttsMode={ttsMode()} />;
}

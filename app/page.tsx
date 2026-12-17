import { Suspense } from "react";
import { Kiosk } from "@/components/Kiosk";
import { getEnv } from "@/lib/env";
import { readHandoff, readKioskFlag } from "@/lib/handoff";
import type { TtsMode } from "@/lib/voice/speak";

/** TTS_PROVIDER, read on the server. Browser speech if the env is not set up yet. */
function ttsMode(): TtsMode {
  try {
    return getEnv().TTS_PROVIDER;
  } catch {
    return "browser";
  }
}

/**
 * Reads what the URL asks for: `?kiosk=1` for the show-floor kiosk, and
 * `?q=…&lang=…` from the hand-off QR on a phone. Done on the server, so a
 * phone opens straight into the chat with no attract screen first.
 */
async function KioskFromUrl({ searchParams }: Pick<PageProps<"/">, "searchParams">) {
  const params = await searchParams;
  return <Kiosk ttsMode={ttsMode()} kiosk={readKioskFlag(params)} handoff={readHandoff(params)} />;
}

// The kiosk screen. Everything interactive lives in the Kiosk client component.
// The page shell is static; the kiosk streams in with it, behind a plain
// screen in the attract screen's colour.
export default function KioskPage({ searchParams }: PageProps<"/">) {
  return (
    <Suspense fallback={<div className="h-dvh w-full bg-teal-950" />}>
      <KioskFromUrl searchParams={searchParams} />
    </Suspense>
  );
}

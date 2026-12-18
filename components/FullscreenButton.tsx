"use client";

import { useSyncExternalStore } from "react";
import type { Lang } from "@/lib/lang";
import { UI_TEXT } from "@/lib/ui-text";

function subscribe(onChange: () => void) {
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

const noSubscribe = () => () => {};

/** Enters full screen (Fullscreen API). Needs a tap or click; quietly does nothing if refused. */
export function enterFullscreen() {
  if (!document.fullscreenEnabled || document.fullscreenElement) return;
  document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
}

/**
 * Full-screen toggle for the header. Hidden where the Fullscreen API is not
 * available (iPhone Safari) and in ?kiosk=1 mode, which enters full screen by
 * itself on the first tap.
 */
export function FullscreenButton({ lang }: { lang: Lang }) {
  const supported = useSyncExternalStore(noSubscribe, () => document.fullscreenEnabled, () => false);
  const on = useSyncExternalStore(subscribe, () => document.fullscreenElement !== null, () => false);
  if (!supported) return null;
  const t = UI_TEXT[lang];

  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={on ? t.fullscreenExit : t.fullscreenEnter}
      title={on ? t.fullscreenExit : t.fullscreenEnter}
      onClick={() => (on ? void document.exitFullscreen().catch(() => {}) : enterFullscreen())}
      className="flex size-14 shrink-0 items-center justify-center rounded-full text-teal-900 transition-colors hover:bg-stone-200 active:bg-stone-300 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
    >
      <svg aria-hidden viewBox="0 0 24 24" className="size-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {on ? (
          <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
        ) : (
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
        )}
      </svg>
    </button>
  );
}

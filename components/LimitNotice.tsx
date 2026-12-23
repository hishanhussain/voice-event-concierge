import type { Lang } from "@/lib/lang";
import { UI_TEXT } from "@/lib/ui-text";

/** The demo video, linked from the daily-limit card. Empty hides the link. */
const DEMO_VIDEO_URL = process.env.NEXT_PUBLIC_DEMO_VIDEO_URL ?? "";

/**
 * A free-plan limit, shown as a calm notice instead of the amber ErrorState:
 * nothing is broken, the demo is waiting for its free quota. "daily" adds a
 * link to the demo video; "minute" counts down until the next question.
 */
export function LimitNotice({
  scope,
  message,
  lang,
  secondsLeft = null,
}: {
  scope: "daily" | "minute";
  /** The fixed answer from the server, in the visitor's language. */
  message: string;
  lang: Lang;
  /** Per-minute only: seconds until the mic comes back. */
  secondsLeft?: number | null;
}) {
  const t = UI_TEXT[lang].limits;
  return (
    <section
      role="status"
      className="flex flex-col gap-3 rounded-2xl border border-sky-200 bg-sky-50 p-4 text-sky-950 sm:p-5"
    >
      <h3 className="flex items-center gap-3 text-lg font-semibold sm:text-xl">
        <svg aria-hidden viewBox="0 0 24 24" className="size-6 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
        {scope === "daily" ? t.dailyTitle : t.minuteTitle}
      </h3>
      <p className="text-lg leading-relaxed sm:text-xl">{message}</p>
      {scope === "minute" && secondsLeft !== null && secondsLeft > 0 && (
        <p className="text-lg font-semibold tabular-nums" aria-live="off">
          {t.countdown(secondsLeft)}
        </p>
      )}
      {scope === "daily" && DEMO_VIDEO_URL !== "" && (
        <a
          href={DEMO_VIDEO_URL}
          target="_blank"
          rel="noreferrer"
          className="flex min-h-12 items-center self-start rounded-full bg-sky-900 px-5 text-base font-semibold text-white active:bg-sky-950 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-sky-900"
        >
          {t.watchVideo}
        </a>
      )}
    </section>
  );
}

"use client";

import { useEffect, useState, type ReactNode } from "react";
import { dirFor, type Lang } from "@/lib/lang";
import { SUGGESTED_QUESTIONS, UI_TEXT } from "@/lib/ui-text";

/** How long each set of three example questions stays up. */
const ROTATE_MS = 6_000;

/** Three questions at a time, English and Arabic in turn: EN 1-3, AR 1-3, EN 4-6, AR 4-6. */
const SETS: { lang: Lang; questions: readonly string[] }[] = [0, 3].flatMap((i) =>
  (["en", "ar"] as const).map((lang) => ({ lang, questions: SUGGESTED_QUESTIONS[lang].slice(i, i + 3) })),
);

type Props = {
  /** The mic button, owned by the kiosk so a spoken question goes straight to the chat. */
  mic: ReactNode;
  /** What the mic heard, shown while it is sent. */
  heard: string;
  /** The mic's status line, if any. */
  status: string | null;
  onStart: (lang: Lang) => void;
  onAsk: (question: string, lang: Lang) => void;
};

/**
 * Shown when nobody is using the kiosk: the invitation in both languages, a
 * large mic, and three example questions that rotate between English and
 * Arabic. Tapping anywhere (or a Start button) opens the chat; tapping a
 * question asks it; speaking asks what was said.
 */
export function AttractScreen({ mic, heard, status, onStart, onAsk }: Props) {
  const [setIndex, setSetIndex] = useState(0);
  const set = SETS[setIndex % SETS.length] ?? SETS[0];

  useEffect(() => {
    const id = setInterval(() => setSetIndex((i) => (i + 1) % SETS.length), ROTATE_MS);
    return () => clearInterval(id);
  }, []);

  return (
    <div
      // A tap on empty space starts in English; buttons (mic included) handle their own taps.
      onClick={(e) => {
        if (!(e.target instanceof Element) || !e.target.closest("button")) onStart("en");
      }}
      className="flex h-dvh w-full flex-col items-center justify-between gap-6 overflow-y-auto bg-teal-950 px-8 py-6 text-white select-none portrait:py-16"
    >
      <header className="flex flex-col items-center gap-1 text-center">
        <p lang="en" className="text-xl font-semibold text-teal-100">
          {UI_TEXT.en.eventName}
        </p>
        <p lang="ar" dir="rtl" className="text-xl font-semibold text-teal-100">
          {UI_TEXT.ar.eventName}
        </p>
      </header>

      <main className="flex w-full max-w-5xl flex-col items-center gap-6 text-center portrait:gap-12">
        <h1 className="flex flex-col gap-3">
          <span lang="en" className="text-4xl font-semibold leading-tight portrait:text-5xl">
            {UI_TEXT.en.attract.title}
          </span>
          <span lang="ar" dir="rtl" className="text-4xl font-semibold leading-tight portrait:text-5xl">
            {UI_TEXT.ar.attract.title}
          </span>
        </h1>

        {mic}

        <div aria-live="polite" className="flex min-h-16 flex-col items-center gap-1">
          {heard !== "" ? (
            <p dir="auto" className="text-3xl leading-snug">
              “{heard}”
            </p>
          ) : status ? (
            <p className="text-xl text-teal-100 portrait:text-2xl">{status}</p>
          ) : (
            <>
              <p lang="en" className="text-xl text-teal-100 portrait:text-2xl">
                {UI_TEXT.en.attract.hint}
              </p>
              <p lang="ar" dir="rtl" className="text-xl text-teal-100 portrait:text-2xl">
                {UI_TEXT.ar.attract.hint}
              </p>
            </>
          )}
        </div>

        <section lang={set.lang} dir={dirFor(set.lang)} aria-label={UI_TEXT[set.lang].attract.examples} className="w-full">
          <ul key={setIndex} className="motion-safe:animate-[attract-in_600ms_ease-out] grid gap-4 landscape:grid-cols-3">
            {set.questions.map((q) => (
              <li key={q} className="flex">
                <button
                  type="button"
                  onClick={() => onAsk(q, set.lang)}
                  className="min-h-20 w-full rounded-3xl border-2 border-teal-700 bg-teal-900 px-6 py-4 text-start text-2xl leading-snug transition-colors hover:border-teal-300 active:bg-teal-800 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-white"
                >
                  {q}
                </button>
              </li>
            ))}
          </ul>
        </section>
      </main>

      <footer className="flex flex-wrap justify-center gap-4">
        {(["en", "ar"] as const).map((lang) => (
          <button
            key={lang}
            type="button"
            lang={lang}
            dir={dirFor(lang)}
            onClick={() => onStart(lang)}
            className="min-h-16 rounded-full bg-white px-10 text-2xl font-semibold text-teal-950 transition-colors hover:bg-teal-50 active:bg-teal-100 focus-visible:outline-3 focus-visible:outline-offset-4 focus-visible:outline-white"
          >
            {UI_TEXT[lang].attract.start}
          </button>
        ))}
      </footer>
    </div>
  );
}

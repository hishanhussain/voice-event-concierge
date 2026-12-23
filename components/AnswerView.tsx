import type { ReactNode } from "react";
import { ErrorState } from "@/components/ErrorState";
import { LimitNotice } from "@/components/LimitNotice";
import { RichText } from "@/components/RichText";
import type { BookingCardState } from "@/lib/booking";
import { detectLang, dirFor, type Lang } from "@/lib/lang";
import { describeSource } from "@/lib/sources";
import { citedNumbers, type AnswerKind, type LimitNoticeData, type SourcePassage } from "@/lib/stream";
import { UI_TEXT } from "@/lib/ui-text";

export type TurnStatus = "searching" | "answering" | "done" | "error";

/** One question and its answer, as the kiosk tracks it. */
export type Turn = {
  id: number;
  question: string;
  /** Language of the question, so of the answer (CLAUDE.md). */
  lang: Lang;
  status: TurnStatus;
  answer: string;
  sources: SourcePassage[];
  answerKind?: AnswerKind;
  error?: string;
  /** A booking card from propose_booking, if the model called it. */
  booking?: BookingCardState;
  /** With a daily_limit or minute_limit answer: the limit, for the notice card. */
  notice?: LimitNoticeData;
  /** "keyword_only": answered with keyword search, the embedding service being at its limit. */
  embedSource?: string | null;
};

type Props = {
  turn: Turn;
  /** UI language, for labels around the answer. */
  uiLang: Lang;
  onOpenSource: (n: number) => void;
  onRetry: () => void;
  /** Reads the finished answer aloud. */
  onListen?: () => void;
  /** Shown under the answer text, e.g. the booking card. */
  children?: ReactNode;
  /** For a minute_limit answer: seconds until the visitor can ask again. */
  secondsLeft?: number | null;
};

function Dots() {
  return (
    <span aria-hidden="true" className="inline-flex gap-1.5">
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="size-2.5 animate-bounce rounded-full bg-teal-700"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}

/**
 * A question bubble and the streamed answer under it. [n] markers become
 * chips that open source n. The chip's visible pill is small so the text
 * stays readable, but its touch area is a full 56px square.
 */
export function AnswerView({ turn, uiLang, onOpenSource, onRetry, onListen, children, secondsLeft = null }: Props) {
  const t = UI_TEXT[turn.lang];
  const streaming = turn.status === "answering";
  const limitScope =
    turn.status === "done" && (turn.answerKind === "daily_limit" || turn.answerKind === "minute_limit")
      ? turn.answerKind === "daily_limit"
        ? "daily"
        : "minute"
      : null;
  const byN = new Map(turn.sources.map((p) => [p.n, p]));
  const cited = turn.status === "done" ? citedNumbers(turn.answer).filter((n) => byN.has(n)) : [];
  const questionLang = detectLang(turn.question, turn.lang);

  return (
    <article className="flex flex-col gap-4">
      <p className="sr-only">{UI_TEXT[uiLang].you}</p>
      <p
        lang={questionLang}
        dir={dirFor(questionLang)}
        className="max-w-[85%] self-end rounded-3xl rounded-ee-md bg-teal-800 px-4 py-3 text-lg leading-snug sm:px-6 sm:py-4 sm:text-xl text-white [overflow-wrap:anywhere]"
      >
        {turn.question}
      </p>

      <div
        lang={turn.lang}
        dir={dirFor(turn.lang)}
        className="flex flex-col gap-4 rounded-3xl rounded-ss-md border border-stone-200 bg-white px-4 py-4 shadow-sm sm:gap-5 sm:px-6 sm:py-5"
      >
        {turn.status === "searching" && (
          <p role="status" className="flex items-center gap-4 text-lg text-stone-600 sm:text-xl">
            <Dots />
            {t.searching}
          </p>
        )}
        {streaming && turn.answer === "" && (
          <p role="status" className="flex items-center gap-4 text-lg text-stone-600 sm:text-xl">
            <Dots />
            {t.writing}
          </p>
        )}

        {limitScope && (
          <LimitNotice scope={limitScope} message={turn.answer} lang={turn.lang} secondsLeft={secondsLeft} />
        )}

        {turn.answer !== "" && !limitScope && (
          <p className="text-xl leading-[1.7] [overflow-wrap:anywhere] sm:text-2xl sm:leading-[1.75]">
            <RichText
              text={turn.answer}
              streaming={streaming}
              renderCite={(n, key) =>
                byN.has(n) ? (
                  <button
                    key={key}
                    type="button"
                    aria-label={t.openSource(n)}
                    onClick={() => onOpenSource(n)}
                    className="group -my-3 inline-flex size-14 items-center justify-center align-middle focus-visible:outline-none"
                  >
                    <span className="inline-flex h-9 min-w-9 items-center justify-center rounded-full border-2 border-teal-700 bg-teal-50 px-2 text-lg font-semibold text-teal-900 transition-colors group-hover:bg-teal-100 group-active:bg-teal-200 group-focus-visible:outline-3 group-focus-visible:outline-teal-700">
                      {n}
                    </span>
                  </button>
                ) : null
              }
            />
            {streaming && (
              <span aria-hidden="true" className="ms-1 inline-block h-7 w-1 animate-pulse bg-teal-700 align-middle" />
            )}
          </p>
        )}

        {onListen && turn.status === "done" && turn.answer !== "" && (
          <button
            type="button"
            onClick={onListen}
            className="flex min-h-12 items-center gap-2 self-start rounded-full border-2 border-teal-800 px-4 text-base font-semibold text-teal-900 transition-colors hover:bg-teal-50 active:bg-teal-100 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
          >
            <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 5 6 9H3v6h3l5 4V5z" />
              <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
            </svg>
            {t.listen}
          </button>
        )}

        {turn.status === "done" && turn.embedSource === "keyword_only" && !limitScope && (
          <p className="text-base text-stone-600">{t.limits.keywordNote}</p>
        )}

        {turn.status === "error" && (
          <ErrorState message={turn.error ?? ""} action={{ label: t.tryAgain, onClick: onRetry }} />
        )}

        {children}

        {cited.length > 0 && (
          <section className="flex flex-col gap-3 border-t border-stone-200 pt-4">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-stone-600">{t.sources}</h3>
            <ul className="flex flex-wrap gap-3">
              {cited.map((n) => {
                const p = byN.get(n);
                if (!p) return null;
                const { fileName, ref } = describeSource(p, turn.lang);
                return (
                  <li key={n} className="min-w-0">
                    <button
                      type="button"
                      onClick={() => onOpenSource(n)}
                      className="flex min-h-14 max-w-full items-center gap-3 rounded-full border border-stone-300 bg-stone-50 py-2 pe-5 ps-2 text-start text-base transition-colors hover:border-teal-700 active:bg-teal-50 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
                    >
                      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-teal-800 font-semibold text-white">
                        {n}
                      </span>
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        <span className="font-semibold">{fileName}</span>
                        {" · "}
                        <RichText text={ref} />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </article>
  );
}

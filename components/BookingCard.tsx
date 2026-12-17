"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { BookingDone } from "@/components/BookingDone";
import {
  canConfirm,
  formatCountdown,
  formatSessionDate,
  formatTime12,
  secondsLeft,
  type BookingCardState,
  type BookingSession,
} from "@/lib/booking";
import type { Lang } from "@/lib/lang";
import { UI_TEXT } from "@/lib/ui-text";

type Props = {
  card: BookingCardState;
  /** The answer's language: the card speaks the visitor's language, like the answer. */
  lang: Lang;
  onConfirm: () => void;
  onCancel: () => void;
  /** Called once when the 2-minute offer runs out on screen. */
  onExpire: () => void;
};

function SessionDetails({ session, lang }: { session: BookingSession; lang: Lang }) {
  const t = UI_TEXT[lang].booking;
  return (
    <>
      <p dir="auto" className="text-2xl font-semibold leading-snug [overflow-wrap:anywhere]">
        {session.title}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xl">
        <dt className="text-stone-600">{t.day(session.day)}</dt>
        <dd>{formatSessionDate(session.date, lang)}</dd>
        <dt className="text-stone-600">{t.time}</dt>
        <dd>
          <bdi dir="ltr" className="whitespace-nowrap">
            {formatTime12(session.start_time, lang)} – {formatTime12(session.end_time, lang)}
          </bdi>
        </dd>
        <dt className="text-stone-600">{t.room}</dt>
        <dd dir="auto">{session.room}</dd>
      </dl>
    </>
  );
}

const buttonBase =
  "min-h-14 rounded-full px-8 text-xl font-semibold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:cursor-not-allowed";

/**
 * The booking card under an answer. For a proposal: the session, seats left,
 * a 2-minute countdown and Confirm / Cancel. Nothing is booked until Confirm,
 * which calls /api/bookings/confirm (via onConfirm). For a full session or one
 * that takes no bookings: the session and a fixed message, no buttons.
 */
export function BookingCard({ card, lang, onConfirm, onCancel, onExpire }: Props) {
  const t = UI_TEXT[lang].booking;
  const [now, setNow] = useState(() => Date.now());

  const ticking = card.kind === "proposal" && (card.status === "pending" || card.status === "error");
  const deadline = card.kind === "proposal" ? card.deadline : 0;
  const expire = useEffectEvent(() => onExpire());

  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => {
      const t2 = Date.now();
      setNow(t2);
      if (secondsLeft(deadline, t2) === 0) {
        clearInterval(timer);
        expire();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [ticking, deadline]);

  if (card.kind === "unavailable") {
    return (
      <section
        aria-label={t.unavailableTitle}
        className="flex flex-col gap-3 rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 text-amber-950"
      >
        <SessionDetails session={card.info} lang={lang} />
        <p role="status" className="text-xl font-semibold">
          {t.unavailable[card.info.reason]}
        </p>
      </section>
    );
  }

  const { proposal, status } = card;
  const left = secondsLeft(card.deadline, now);
  const open = canConfirm(card, now);
  const errorText = card.error ? t.errors[card.error] : null;

  return (
    <section
      aria-label={t.title}
      className="flex flex-col gap-4 rounded-2xl border-2 border-teal-700 bg-teal-50/60 p-4 sm:p-5"
    >
      <p className="text-sm font-semibold uppercase tracking-wide text-teal-800">{t.title}</p>
      <SessionDetails session={proposal} lang={lang} />

      {status === "confirmed" && card.code ? (
        <BookingDone code={card.code} sessionId={proposal.session_id} room={proposal.room} lang={lang} />
      ) : status === "cancelled" ? (
        <p role="status" className="text-xl text-stone-700">
          {t.cancelled}
        </p>
      ) : (
        <>
          {(status === "pending" || status === "confirming") && (
            <p className="text-xl">{t.seatsLeft(proposal.seats_left, proposal.seat_limit)}</p>
          )}
          {errorText && (
            <p role="alert" className="rounded-xl bg-amber-100 p-3 text-xl text-amber-950">
              {errorText}
            </p>
          )}
          {open || status === "confirming" ? (
            <>
              <p className="text-lg text-stone-600">
                {t.notYet}{" "}
                <span role="timer" aria-live="off">
                  {t.expiresIn}{" "}
                  <bdi dir="ltr" className="font-semibold tabular-nums text-stone-900">
                    {formatCountdown(left)}
                  </bdi>
                </span>
              </p>
              {status === "pending" && <p className="text-lg text-stone-600">{t.sayYesNoHint}</p>}
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={onConfirm}
                  disabled={status === "confirming"}
                  className={`${buttonBase} bg-teal-800 text-white hover:bg-teal-900 active:bg-teal-950 disabled:bg-teal-700`}
                >
                  {status === "confirming" ? t.confirming : t.confirm}
                </button>
                <button
                  type="button"
                  onClick={onCancel}
                  disabled={status === "confirming"}
                  className={`${buttonBase} border-2 border-stone-300 bg-white text-stone-800 hover:border-stone-500 active:bg-stone-100 disabled:text-stone-400`}
                >
                  {t.cancel}
                </button>
              </div>
            </>
          ) : (
            !errorText && (
              <p role="alert" className="rounded-xl bg-amber-100 p-3 text-xl text-amber-950">
                {t.errors.expired}
              </p>
            )
          )}
        </>
      )}
    </section>
  );
}

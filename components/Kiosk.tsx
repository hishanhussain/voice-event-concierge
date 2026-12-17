"use client";

import { useEffect, useRef, useState } from "react";
import { AnswerView, type Turn } from "@/components/AnswerView";
import { BookingCard } from "@/components/BookingCard";
import { LanguageToggle } from "@/components/LanguageToggle";
import { MicButton, type VoiceTranscript } from "@/components/MicButton";
import { SourceCard } from "@/components/SourceCard";
import { SuggestedQuestions } from "@/components/SuggestedQuestions";
import {
  canConfirm,
  confirmErrorSchema,
  confirmSuccessSchema,
  isConfirmable,
  type BookingCardState,
  type ConfirmErrorCode,
} from "@/lib/booking";
import { detectLang, dirFor, type Lang } from "@/lib/lang";
import { readChatStream } from "@/lib/stream";
import { UI_TEXT } from "@/lib/ui-text";
import { matchConfirmIntent } from "@/lib/voice/confirmIntent";
import { createSentenceSplitter } from "@/lib/voice/sentences";
import { createSpeaker, type Speaker, type TtsMode } from "@/lib/voice/speak";

/** Same caps as /api/chat (CLAUDE.md). */
const MAX_QUESTION_CHARS = 500;
const MAX_HISTORY_TURNS = 3; // 3 questions + 3 answers = the route's 6-message limit
const MAX_HISTORY_CHARS = 2_000;
/** How long a spoken question stays in the input box before it is sent. */
const TRANSCRIPT_SHOW_MS = 700;

/** `?tts=browser` or `?tts=orpheus` in the URL overrides TTS_PROVIDER, for testing. */
function ttsOverride(): TtsMode | null {
  const v = new URLSearchParams(window.location.search).get("tts");
  return v === "browser" || v === "orpheus" ? v : null;
}

/** The turn whose booking card is waiting for a yes or no, if any (the newest). */
function openCardTurn(turns: Turn[]): Turn | undefined {
  const now = Date.now();
  return turns.findLast((turn) => canConfirm(turn.booking, now));
}

/** The card on this turn still takes a yes (not answered, not expired). */
function cardStillOpen(turn: Turn | undefined): turn is Turn {
  return turn !== undefined && canConfirm(turn.booking, Date.now());
}

/** "K7M2QX" -> "K 7 M 2 Q X", so the voice spells the code instead of reading it as a word. */
function spell(code: string): string {
  return code.split("").join(" ");
}

/** first_audio_ms for one answer, sent once to /api/log. */
function sendFirstAudio(requestId: string, firstAudioMs: number) {
  const body = JSON.stringify({ request_id: requestId, first_audio_ms: firstAudioMs });
  // A string body goes as text/plain: no CORS preflight, and the route reads it as JSON.
  if (typeof navigator !== "undefined" && navigator.sendBeacon?.("/api/log", body)) return;
  void fetch("/api/log", { method: "POST", body, keepalive: true }).catch(() => {});
}

/**
 * first_audio_ms for one answer: from sending the question to /api/chat to the
 * first sound of its answer. Sent once, when the answer has started to sound
 * and the stream has ended (/api/chat writes its request_log row just before
 * the stream closes, so the row is there to update).
 */
function createFirstAudioTimer() {
  const sentAt = performance.now();
  let firstAudioMs: number | null = null;
  let requestId: string | undefined;
  let ended = false;
  let reported = false;
  const report = () => {
    if (reported || firstAudioMs === null || !requestId || !ended) return;
    reported = true;
    sendFirstAudio(requestId, firstAudioMs);
  };
  return {
    audioStarted() {
      if (firstAudioMs !== null) return;
      firstAudioMs = Math.round(performance.now() - sentAt);
      report();
    },
    setRequestId(id: string | undefined) {
      requestId = id;
    },
    streamEnded() {
      ended = true;
      report();
    },
  };
}

type HistoryMessage = { role: "user" | "assistant"; content: string };

/** Earlier answered turns, so follow-ups like "and where is it?" work. */
function buildHistory(turns: Turn[]): HistoryMessage[] {
  return turns
    .filter((t) => t.status === "done" && (t.answerKind === "llm" || t.answerKind === "llm_fallback"))
    .slice(-MAX_HISTORY_TURNS)
    .flatMap((t): HistoryMessage[] => [
      { role: "user", content: t.question },
      { role: "assistant", content: t.answer.slice(0, MAX_HISTORY_CHARS) },
    ]);
}

/**
 * The kiosk screen: header with language toggle, the conversation, suggested
 * questions and a text box. Portrait screens (1080x1920) stack the
 * suggestions under the conversation; landscape laptops put them in a side
 * column. The mic (M9) fills the input box with the transcript, then asks.
 *
 * Voice out (M10): each answer is split into sentences as it streams, and each
 * finished sentence is spoken (lib/voice/speak.ts). Any tap on the screen, or
 * a press on the mic, stops the voice at once. While a booking card waits, a
 * spoken reply is matched as yes or no (lib/voice/confirmIntent.ts) instead of
 * being asked as a question; anything unclear asks again.
 */
export function Kiosk({ ttsMode = "browser" }: { ttsMode?: TtsMode }) {
  const [uiLang, setUiLang] = useState<Lang>("en");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [openSource, setOpenSource] = useState<{ turnId: number; n: number } | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const sendTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const speaker = useRef<Speaker | null>(null);
  /** The turn whose answer may still be spoken; a tap sets it to null, so later sentences stay quiet. */
  const speechTurn = useRef<number | null>(null);
  const turnsRef = useRef<Turn[]>(turns);

  const t = UI_TEXT[uiLang];
  const tooLong = draft.trim().length > MAX_QUESTION_CHARS;

  // The whole document follows the UI language, so scrollbars, the dialog
  // and any text outside the kiosk root get the right direction too.
  useEffect(() => {
    document.documentElement.lang = uiLang;
    document.documentElement.dir = dirFor(uiLang);
  }, [uiLang]);

  // Follow the streaming answer, unless the visitor scrolled up to read.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (openSource && !dialog.open) dialog.showModal();
    if (!openSource && dialog.open) dialog.close();
  }, [openSource]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      clearTimeout(sendTimer.current);
    },
    [],
  );

  useEffect(() => {
    const s = createSpeaker({ mode: ttsOverride() ?? ttsMode });
    speaker.current = s;
    return () => {
      s.dispose();
      if (speaker.current === s) speaker.current = null;
    };
  }, [ttsMode]);

  // Spoken replies arrive in callbacks made before the latest render.
  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  /** Stops the voice now; the answer still streaming onto the screen stays silent. */
  function stopSpeech() {
    speechTurn.current = null;
    speaker.current?.cancel();
  }

  /** Something the kiosk says itself (booking prompts and results), in the visitor's language. */
  function say(text: string, lang: Lang) {
    speechTurn.current = null;
    speaker.current?.cancel();
    speaker.current?.enqueue(text, lang);
  }

  function update(id: number, change: (turn: Turn) => Turn) {
    setTurns((prev) => prev.map((turn) => (turn.id === id ? change(turn) : turn)));
  }

  /** `voice` is set for a spoken question: its STT time is logged, and Whisper's language breaks ties. */
  async function ask(raw: string, voice?: { sttMs: number | null; lang: Lang | null }) {
    clearTimeout(sendTimer.current);
    const question = raw.trim();
    if (question === "" || question.length > MAX_QUESTION_CHARS) return;

    // A new question interrupts one still streaming: keep what it said so far.
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const id = nextId.current++;
    stopSpeech();
    speechTurn.current = id;
    const hintLang = voice?.lang ?? uiLang;
    const lang = detectLang(question, hintLang);
    const text = UI_TEXT[lang];
    const history = buildHistory(turns);
    stickToBottom.current = true;
    setDraft("");
    setTurns((prev) => [
      ...prev
        .map((turn): Turn =>
          turn.status === "searching" || turn.status === "answering" ? { ...turn, status: "done" } : turn,
        )
        .filter((turn) => turn.status !== "done" || turn.answer !== "" || turn.answerKind !== undefined),
      { id, question, lang, status: "searching", answer: "", sources: [] },
    ]);

    const fail = (error: string) => update(id, (turn) => ({ ...turn, status: "error", error }));

    // Voice out: speak each sentence as soon as it is complete.
    const splitter = createSentenceSplitter();
    const timer = createFirstAudioTimer();
    const speak = (sentences: string[]) => {
      for (const sentence of sentences) {
        if (speechTurn.current !== id) return;
        speaker.current?.enqueue(sentence, lang, { onStart: timer.audioStarted });
      }
    };

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question,
          lang: hintLang,
          history,
          ...(voice?.sttMs != null ? { stt_ms: Math.round(voice.sttMs) } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        fail(text.requestError);
        return;
      }
      let finished = false;
      for await (const event of readChatStream(res.body)) {
        switch (event.type) {
          case "sources":
            update(id, (turn) => ({ ...turn, status: "answering", sources: event.data.passages }));
            break;
          case "text":
            update(id, (turn) => ({ ...turn, status: "answering", answer: turn.answer + event.data.text }));
            speak(splitter.push(event.data.text));
            break;
          case "booking_proposal": {
            const proposal = event.data;
            const deadline = Date.now() + proposal.expires_in_s * 1000;
            update(id, (turn) => ({ ...turn, booking: { kind: "proposal", proposal, deadline, status: "pending" } }));
            break;
          }
          case "booking_unavailable":
            update(id, (turn) => ({ ...turn, booking: { kind: "unavailable", info: event.data } }));
            break;
          case "done":
            finished = true;
            timer.setRequestId(event.data.request_id);
            speak(splitter.flush());
            update(id, (turn) => ({ ...turn, status: "done", answerKind: event.data.answer_kind }));
            break;
          case "error":
            finished = true;
            fail(event.data.message);
            break;
        }
      }
      timer.streamEnded();
      if (!finished && !controller.signal.aborted) fail(text.cutOff);
    } catch {
      if (!controller.signal.aborted) fail(text.networkError);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  function updateBooking(id: number, change: (card: Extract<BookingCardState, { kind: "proposal" }>) => BookingCardState) {
    update(id, (turn) => (turn.booking?.kind === "proposal" ? { ...turn, booking: change(turn.booking) } : turn));
  }

  /**
   * The visitor tapped Confirm. This is the only way the kiosk books a seat:
   * /api/bookings/confirm runs confirm_booking, which re-checks everything.
   */
  async function confirmBooking(turn: Turn) {
    const card = turn.booking;
    // The server re-checks expiry; the card hides Confirm once its countdown ends.
    if (card?.kind !== "proposal" || !isConfirmable(card)) return;
    updateBooking(turn.id, (c) => ({ ...c, status: "confirming", error: undefined }));

    let code: string | undefined;
    let error: ConfirmErrorCode = "failed";
    try {
      const res = await fetch("/api/bookings/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposal_id: card.proposal.proposal_id }),
      });
      const json: unknown = await res.json().catch(() => null);
      if (res.ok) {
        const ok = confirmSuccessSchema.safeParse(json);
        if (ok.success) code = ok.data.booking_code;
      } else {
        const bad = confirmErrorSchema.safeParse(json);
        if (bad.success) error = bad.data.code;
      }
    } catch {
      // network failure: "failed", which the visitor can retry
    }
    updateBooking(turn.id, (c) =>
      code ? { ...c, status: "confirmed", code, error: undefined } : { ...c, status: "error", error },
    );
    const bt = UI_TEXT[turn.lang].booking;
    say(code ? bt.spokenBooked(spell(code)) : bt.errors[error], turn.lang);
  }

  /** Cancel only closes the card; the unconfirmed proposal expires by itself in 2 minutes. */
  function cancelBooking(turn: Turn) {
    updateBooking(turn.id, (c) => (c.status === "confirming" ? c : { ...c, status: "cancelled", error: undefined }));
  }

  function expireBooking(turn: Turn) {
    updateBooking(turn.id, (c) =>
      c.status === "pending" || c.status === "error" ? { ...c, status: "error", error: "expired" } : c,
    );
  }

  function retry(turn: Turn) {
    setTurns((prev) => prev.filter((x) => x.id !== turn.id));
    void ask(turn.question);
  }

  /**
   * A spoken reply while a booking card waits. Only a clear yes books and only
   * a clear no cancels; anything else ("maybe", "yes but not that one") asks
   * again, and the card stays as it was. A card that expired meanwhile lets
   * the words through as a normal question.
   */
  function answerCard(turnId: number, reply: string, voice: { sttMs: number | null; lang: Lang | null }) {
    const turn = turnsRef.current.find((x) => x.id === turnId);
    if (!cardStillOpen(turn)) {
      void ask(reply, voice);
      return;
    }
    setDraft("");
    const bt = UI_TEXT[turn.lang].booking;
    switch (matchConfirmIntent(reply)) {
      case "yes":
        setVoiceStatus(null);
        void confirmBooking(turn);
        break;
      case "no":
        setVoiceStatus(null);
        cancelBooking(turn);
        say(bt.spokenCancelled, turn.lang);
        break;
      case "unclear":
        setVoiceStatus(bt.sayYesNo);
        say(bt.sayYesNo, turn.lang);
        break;
    }
  }

  /** Show the words in the input box for a moment, so the visitor sees what was heard, then ask (or answer the card). */
  function onTranscript(t: VoiceTranscript) {
    const question = t.text.slice(0, MAX_QUESTION_CHARS);
    const voice = { sttMs: t.sttMs, lang: t.lang };
    const cardTurn = openCardTurn(turnsRef.current);
    setDraft(question);
    clearTimeout(sendTimer.current);
    sendTimer.current = setTimeout(
      () => (cardTurn ? answerCard(cardTurn.id, question, voice) : void ask(question, voice)),
      TRANSCRIPT_SHOW_MS,
    );
  }

  function startOver() {
    stopSpeech();
    clearTimeout(sendTimer.current);
    abortRef.current?.abort();
    abortRef.current = null;
    setTurns([]);
    setDraft("");
    setOpenSource(null);
  }

  const openTurn = openSource ? turns.find((x) => x.id === openSource.turnId) : undefined;
  const openPassage = openTurn?.sources.find((p) => p.n === openSource?.n);

  return (
    <div
      lang={uiLang}
      dir={dirFor(uiLang)}
      // Any touch on the screen (the mic included) stops the voice at once.
      onPointerDownCapture={stopSpeech}
      className="flex h-dvh w-full flex-col overflow-hidden bg-[#f7f3ec] text-stone-900"
    >
      <header className="flex items-center justify-between gap-4 border-b border-stone-200 bg-white/70 px-6 py-3">
        <div className="flex min-w-0 flex-col">
          <p className="text-sm font-semibold uppercase tracking-widest text-teal-800">{t.concierge}</p>
          <h1 className="text-2xl font-semibold leading-tight">{t.eventName}</h1>
          <p className="text-base text-stone-600">{t.eventDates}</p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {turns.length > 0 && (
            <button
              type="button"
              onClick={startOver}
              className="min-h-14 rounded-full px-5 text-lg font-semibold text-stone-700 transition-colors hover:bg-stone-200 active:bg-stone-300 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
            >
              {t.startOver}
            </button>
          )}
          <LanguageToggle lang={uiLang} onChange={setUiLang} />
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_auto] landscape:grid-cols-[minmax(0,1fr)_minmax(16rem,22rem)] landscape:grid-rows-1">
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
          className="min-h-0 overflow-y-auto overscroll-contain px-6 py-6"
        >
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-8">
            {turns.length === 0 ? (
              <section className="flex flex-col gap-4 py-8 portrait:py-24">
                <h2 className="text-4xl font-semibold leading-tight">{t.welcomeTitle}</h2>
                <p className="max-w-2xl text-xl leading-relaxed text-stone-600">{t.welcomeBody}</p>
              </section>
            ) : (
              turns.map((turn) => (
                <AnswerView
                  key={turn.id}
                  turn={turn}
                  uiLang={uiLang}
                  onOpenSource={(n) => setOpenSource({ turnId: turn.id, n })}
                  onRetry={() => retry(turn)}
                >
                  {turn.booking && (
                    <BookingCard
                      card={turn.booking}
                      lang={turn.lang}
                      onConfirm={() => void confirmBooking(turn)}
                      onCancel={() => cancelBooking(turn)}
                      onExpire={() => expireBooking(turn)}
                    />
                  )}
                </AnswerView>
              ))
            )}
          </div>
        </div>

        <aside className="min-h-0 overflow-y-auto border-t border-stone-200 px-6 py-4 landscape:border-s landscape:border-t-0">
          <SuggestedQuestions lang={uiLang} onAsk={(q) => void ask(q)} />
        </aside>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask(draft);
        }}
        className="flex flex-col gap-2 border-t border-stone-200 bg-white px-6 py-4"
      >
        <div className="flex gap-3">
          <MicButton
            lang={uiLang}
            onTranscript={onTranscript}
            onInterim={setDraft}
            onStart={() => {
              stopSpeech();
              clearTimeout(sendTimer.current);
              setDraft("");
            }}
            onStatus={setVoiceStatus}
          />
          <label htmlFor="question" className="sr-only">
            {t.inputLabel}
          </label>
          <input
            id="question"
            type="text"
            dir="auto"
            autoComplete="off"
            enterKeyHint="send"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t.inputPlaceholder}
            aria-invalid={tooLong}
            aria-describedby={tooLong ? "question-error" : undefined}
            className="min-h-14 min-w-0 flex-1 rounded-full border-2 border-stone-300 bg-white px-6 text-xl placeholder:text-stone-400 focus:border-teal-700 focus:outline-none aria-invalid:border-amber-700"
          />
          <button
            type="submit"
            disabled={draft.trim() === "" || tooLong}
            className="min-h-14 shrink-0 rounded-full bg-teal-800 px-8 text-xl font-semibold text-white transition-colors hover:bg-teal-900 active:bg-teal-950 disabled:bg-stone-300 disabled:text-stone-500 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
          >
            {t.send}
          </button>
        </div>
        <p aria-live="polite" className="min-h-0 px-6 text-base text-stone-700 empty:hidden">
          {voiceStatus ?? ""}
        </p>
        {tooLong && (
          <p id="question-error" className="px-6 text-base text-amber-800">
            {t.tooLong(MAX_QUESTION_CHARS)}
          </p>
        )}
      </form>

      <dialog
        ref={dialogRef}
        lang={uiLang}
        dir={dirFor(uiLang)}
        onClose={() => setOpenSource(null)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setOpenSource(null); // tap on the backdrop
        }}
        className="m-auto max-h-[85dvh] w-[min(46rem,calc(100vw-2rem))] rounded-3xl bg-white p-0 text-stone-900 shadow-2xl backdrop:bg-stone-950/50"
      >
        {openPassage && (
          <div className="flex flex-col gap-6 p-6">
            <SourceCard passage={openPassage} lang={uiLang} />
            <button
              type="button"
              onClick={() => setOpenSource(null)}
              className="min-h-14 self-end rounded-full bg-teal-800 px-8 text-lg font-semibold text-white active:bg-teal-950 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
            >
              {t.close}
            </button>
          </div>
        )}
      </dialog>
    </div>
  );
}

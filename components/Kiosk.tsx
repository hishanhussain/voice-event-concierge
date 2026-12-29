"use client";

import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { AnswerView, type Turn } from "@/components/AnswerView";
import { AttractScreen } from "@/components/AttractScreen";
import { BookingCard } from "@/components/BookingCard";
import { ErrorState } from "@/components/ErrorState";
import { enterFullscreen, FullscreenButton } from "@/components/FullscreenButton";
import { HandoffQR } from "@/components/HandoffQR";
import { LanguageToggle } from "@/components/LanguageToggle";
import { MicButton, type VoiceTranscript } from "@/components/MicButton";
import { QuotaLine } from "@/components/QuotaLine";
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
import { HANDOFF_LANG_PARAM, HANDOFF_QUESTION_PARAM, type Handoff } from "@/lib/handoff";
import { createIdleTimer, watchActivity, type IdleTimer } from "@/lib/idle";
import { getOnline, getServerOnline, subscribeOnline } from "@/lib/online";
import { detectLang, dirFor, type Lang } from "@/lib/lang";
import { minuteLimitAnswer } from "@/lib/llm/prompts";
import { readChatStream } from "@/lib/stream";
import { UI_TEXT } from "@/lib/ui-text";
import { matchConfirmIntent } from "@/lib/voice/confirmIntent";
import { createSentenceSplitter, splitSentences } from "@/lib/voice/sentences";
import { createSpeaker, type Speaker, type TtsMode } from "@/lib/voice/speak";

/** Same caps as /api/chat (CLAUDE.md). */
const MAX_QUESTION_CHARS = 500;
const MAX_HISTORY_TURNS = 3; // 3 questions + 3 answers = the route's 6-message limit
const MAX_HISTORY_CHARS = 2_000;
/** How long a spoken question stays in the input box before it is sent. */
const TRANSCRIPT_SHOW_MS = 700;

/** /api/chat's 429 body when our own per-IP limit is reached. */
const ownLimitSchema = z.object({
  limit: z.number().nullable().optional(),
  retry_after_s: z.number().nullable().optional(),
});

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

type KioskProps = {
  ttsMode?: TtsMode;
  /** ?kiosk=1: full screen on the first tap, no browser-like bits, no full-screen button. */
  kiosk?: boolean;
  /** Opened from the hand-off QR on a phone: the question is asked again on open, and there is no attract screen or idle reset. */
  handoff?: Handoff | null;
};

/** The newest turn with an answer on screen: its question goes in the hand-off QR. */
function lastAnswered(turns: Turn[]): Turn | undefined {
  return turns.findLast((turn) => turn.status === "done" && turn.answer !== "");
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
 * being asked as a question; anything unclear asks again. While the kiosk
 * speaks, the sentence being spoken is shown as a caption above the input.
 *
 * Kiosk mode (M11): with nobody there it shows the attract screen. After
 * IDLE_TIMEOUT_MS with no touch, key or speech (lib/idle.ts) it clears the
 * chat, booking cards and speech queue and goes back to it. A phone opened
 * from the hand-off QR skips both.
 */
export function Kiosk({ ttsMode = "browser", kiosk = false, handoff = null }: KioskProps) {
  const [screen, setScreen] = useState<"attract" | "chat">(handoff ? "chat" : "attract");
  const [uiLang, setUiLang] = useState<Lang>(handoff?.lang ?? "en");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [openSource, setOpenSource] = useState<{ turnId: number; n: number } | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<string | null>(null);
  /** What the kiosk is saying right now, shown as a caption. */
  const [caption, setCaption] = useState<{ text: string; lang: Lang } | null>(null);
  /**
   * A free per-minute limit was reached: the mic and Ask button wait
   * `seconds`, and the turn's notice card counts down, then goes away.
   */
  const [pause, setPause] = useState<{ turnId: number; seconds: number } | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  /** Bumped after each answer, so the quota line reads /api/quota again. */
  const [quotaKey, setQuotaKey] = useState(0);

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
  const micActive = useRef(false);
  const idle = useRef<IdleTimer | null>(null);

  const t = UI_TEXT[uiLang];
  const online = useSyncExternalStore(subscribeOnline, getOnline, getServerOnline);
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
    const s = createSpeaker({
      mode: ttsOverride() ?? ttsMode,
      onSpeakingChange: (speaking) => {
        if (speaking) return;
        setCaption(null);
        idle.current?.poke(); // the 60 seconds count from the end of the answer
      },
    });
    speaker.current = s;
    // iOS plays nothing until the page makes a sound inside a tap: unlock on the first one.
    const unlock = () => s.unlock();
    document.addEventListener("click", unlock, true);
    document.addEventListener("touchend", unlock, true);
    return () => {
      document.removeEventListener("click", unlock, true);
      document.removeEventListener("touchend", unlock, true);
      s.dispose();
      if (speaker.current === s) speaker.current = null;
    };
  }, [ttsMode]);

  // Spoken replies arrive in callbacks made before the latest render.
  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  // The per-minute countdown: once it reaches 0 the card goes and the mic comes back.
  useEffect(() => {
    if (!pause) return;
    const until = Date.now() + pause.seconds * 1000;
    const timer = setInterval(() => {
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left > 0) {
        setSecondsLeft(left);
        return;
      }
      setSecondsLeft(null);
      setPause(null);
      setTurns((prev) => prev.filter((turn) => turn.id !== pause.turnId));
    }, 1000);
    return () => clearInterval(timer);
  }, [pause]);

  /** Starts the per-minute pause for a turn. */
  function pauseFor(turnId: number, seconds: number) {
    const s = Math.max(1, Math.ceil(seconds));
    setSecondsLeft(s);
    setPause({ turnId, seconds: s });
  }

  // ?kiosk=1: no browser-like bits (app/globals.css), no long-press menu, and
  // full screen again on any tap (the Fullscreen API needs a tap to enter).
  useEffect(() => {
    if (!kiosk) return;
    const root = document.documentElement;
    root.classList.add("kiosk");
    const noMenu = (e: Event) => e.preventDefault();
    document.addEventListener("contextmenu", noMenu);
    document.addEventListener("click", enterFullscreen, true);
    return () => {
      root.classList.remove("kiosk");
      document.removeEventListener("contextmenu", noMenu);
      document.removeEventListener("click", enterFullscreen, true);
    };
  }, [kiosk]);

  /** Stops the voice now; the answer still streaming onto the screen stays silent. */
  function stopSpeech() {
    speechTurn.current = null;
    speaker.current?.cancel();
  }

  /** Something the kiosk says itself (booking prompts and results), in the visitor's language. */
  function say(text: string, lang: Lang) {
    speechTurn.current = null;
    speaker.current?.cancel();
    speaker.current?.enqueue(text, lang, { onStart: (spoken) => setCaption({ text: spoken, lang }) });
  }

  /** Reads a finished answer aloud again (the Listen button). A tap, so it works on iOS too. */
  function listen(turn: Turn) {
    speechTurn.current = null;
    speaker.current?.cancel();
    speaker.current?.unlock();
    for (const sentence of splitSentences(turn.answer)) {
      speaker.current?.enqueue(sentence, turn.lang, { onStart: (spoken) => setCaption({ text: spoken, lang: turn.lang }) });
    }
  }

  function update(id: number, change: (turn: Turn) => Turn) {
    setTurns((prev) => prev.map((turn) => (turn.id === id ? change(turn) : turn)));
  }

  /**
   * `voice` is set for a spoken question: its STT time is logged, and Whisper's language breaks ties.
   * `silent` shows the answer without speaking it (the hand-off question on a phone).
   */
  async function ask(raw: string, voice?: { sttMs: number | null; lang: Lang | null }, { silent = false } = {}) {
    clearTimeout(sendTimer.current);
    const question = raw.trim();
    if (question === "" || question.length > MAX_QUESTION_CHARS) return;
    // A per-minute free limit is counting down: asking now would only hit it again.
    if (pause) return;

    // A new question interrupts one still streaming: keep what it said so far.
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const id = nextId.current++;
    setScreen("chat");
    stopSpeech();
    speechTurn.current = silent ? null : id;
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
        speaker.current?.enqueue(sentence, lang, {
          onStart: (spoken) => {
            timer.audioStarted();
            setCaption({ text: spoken, lang });
          },
        });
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
      if (res.status === 429) {
        // Our own per-IP limit: shown as the per-minute notice when the wait is known.
        const limited = ownLimitSchema.safeParse(await res.json().catch(() => null));
        const wait = limited.success ? limited.data.retry_after_s : null;
        if (!limited.success || wait == null) {
          fail(text.rateLimited);
          return;
        }
        const notice = {
          service: "kiosk",
          scope: "minute",
          unit: "requests",
          limit: limited.data.limit ?? null,
          reset_seconds: wait,
        } as const;
        const answer = minuteLimitAnswer(lang, notice);
        update(id, (turn) => ({ ...turn, status: "done", answer, answerKind: "minute_limit", notice }));
        speak(splitSentences(answer));
        pauseFor(id, wait);
        return;
      }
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
            update(id, (turn) => ({
              ...turn,
              status: "done",
              answerKind: event.data.answer_kind,
              notice: event.data.notice ?? undefined,
              embedSource: event.data.embed_source ?? null,
            }));
            if (event.data.answer_kind === "minute_limit") pauseFor(id, event.data.notice?.reset_seconds ?? 60);
            setQuotaKey((k) => k + 1);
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
    setPause(null);
    setSecondsLeft(null);
  }

  /** The next visitor starts from nothing: no chat, no booking cards, no voice, English. */
  const resetForNextVisitor = useEffectEvent(() => {
    startOver();
    setVoiceStatus(null);
    setCaption(null);
    setUiLang("en");
    setScreen("attract");
  });

  // Idle reset, only while the chat is on screen and not on a hand-off phone.
  useEffect(() => {
    if (handoff || screen !== "chat") return;
    const timer = createIdleTimer({
      onIdle: () => resetForNextVisitor(),
      // Someone is still there while the kiosk talks, listens or streams an answer.
      isBusy: () => micActive.current || abortRef.current !== null || (speaker.current?.isSpeaking() ?? false),
    });
    idle.current = timer;
    timer.start();
    const stopWatching = watchActivity(document, timer);
    return () => {
      stopWatching();
      timer.stop();
      if (idle.current === timer) idle.current = null;
    };
  }, [handoff, screen]);

  // A phone opened from the hand-off QR asks the kiosk's question again, so
  // the visitor sees it answered with its sources. Shown, not spoken: a phone
  // should not start talking by itself. Then q and lang leave the address bar,
  // so a refresh does not ask (and spend the free quota) again.
  const askFromKiosk = useEffectEvent((h: Handoff) => {
    void ask(h.question, undefined, { silent: true });
    const url = new URL(window.location.href);
    url.searchParams.delete(HANDOFF_QUESTION_PARAM);
    url.searchParams.delete(HANDOFF_LANG_PARAM);
    window.history.replaceState(null, "", url);
  });
  const autoAsked = useRef(false);
  useEffect(() => {
    if (!handoff || autoAsked.current) return;
    autoAsked.current = true; // once, even when React runs effects twice in dev
    askFromKiosk(handoff);
  }, [handoff]);

  const openTurn = openSource ? turns.find((x) => x.id === openSource.turnId) : undefined;
  const openPassage = openTurn?.sources.find((p) => p.n === openSource?.n);
  const handoffTurn = handoff ? undefined : lastAnswered(turns);

  const micProps = {
    lang: uiLang,
    disabled: pause !== null,
    onTranscript,
    onInterim: setDraft,
    onStart: () => {
      stopSpeech();
      clearTimeout(sendTimer.current);
      setDraft("");
    },
    onStatus: setVoiceStatus,
    onActiveChange: (active: boolean) => {
      micActive.current = active;
      if (!active) idle.current?.poke();
    },
  };

  if (screen === "attract") {
    return (
      <AttractScreen
        mic={<MicButton {...micProps} size="lg" />}
        heard={draft}
        status={voiceStatus}
        onStart={(lang) => {
          setUiLang(lang);
          setScreen("chat");
        }}
        onAsk={(question, lang) => {
          setUiLang(lang);
          void ask(question);
        }}
      />
    );
  }

  return (
    <div
      lang={uiLang}
      dir={dirFor(uiLang)}
      // Any touch on the screen (the mic included) stops the voice at once.
      onPointerDownCapture={stopSpeech}
      className="flex h-dvh w-full flex-col overflow-hidden bg-[#f7f3ec] text-stone-900"
    >
      <header className="flex items-center justify-between gap-3 border-b border-stone-200 bg-white/70 px-4 py-2 sm:gap-4 sm:px-6 sm:py-3">
        <div className="flex min-w-0 flex-col">
          <p className="text-sm font-semibold uppercase tracking-widest text-teal-800 max-sm:hidden">{t.concierge}</p>
          <h1 className="text-lg font-semibold leading-tight sm:text-2xl">{t.eventName}</h1>
          <p className="text-base text-stone-600 max-sm:hidden">{t.eventDates}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-3">
          {turns.length > 0 && (
            <button
              type="button"
              onClick={startOver}
              className="min-h-12 rounded-full px-3 text-base font-semibold text-stone-700 transition-colors sm:min-h-14 sm:px-5 sm:text-lg hover:bg-stone-200 active:bg-stone-300 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
            >
              {t.startOver}
            </button>
          )}
          <LanguageToggle lang={uiLang} onChange={setUiLang} />
          {!kiosk && !handoff && <FullscreenButton lang={uiLang} />}
        </div>
      </header>

      {!online && (
        <div className="px-4 pt-3 sm:px-6">
          <ErrorState live="status" message={t.offline} />
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] landscape:grid-cols-[minmax(0,1fr)_minmax(16rem,22rem)] landscape:grid-rows-1">
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
          className="min-h-0 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-6"
        >
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 sm:gap-8">
            {turns.length === 0 ? (
              <section className="flex flex-col gap-3 py-2 sm:gap-4 sm:py-8 sm:portrait:py-24">
                <h2 className="text-3xl font-semibold leading-tight sm:text-4xl">{t.welcomeTitle}</h2>
                <p className="max-w-2xl text-lg leading-relaxed text-stone-600 sm:text-xl">{t.welcomeBody}</p>
              </section>
            ) : (
              turns.map((turn) => (
                <AnswerView
                  key={turn.id}
                  turn={turn}
                  uiLang={uiLang}
                  onOpenSource={(n) => setOpenSource({ turnId: turn.id, n })}
                  onRetry={() => retry(turn)}
                  onListen={() => listen(turn)}
                  secondsLeft={pause?.turnId === turn.id ? secondsLeft : null}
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

        <aside
          // On a phone, once there is a conversation, the chat gets the whole screen.
          className={`flex min-h-0 flex-col gap-6 border-t border-stone-200 px-4 py-3 sm:overflow-y-auto sm:px-6 sm:py-4 landscape:border-s landscape:border-t-0 ${turns.length > 0 ? "max-sm:hidden" : ""}`}
        >
          {handoffTurn && (
            // A phone has no one to hand off to.
            <div className="max-sm:hidden">
              <HandoffQR question={handoffTurn.question} lang={handoffTurn.lang} uiLang={uiLang} />
            </div>
          )}
          <SuggestedQuestions lang={uiLang} onAsk={(q) => void ask(q)} />
        </aside>
      </div>

      {caption && (
        // Captions for what the kiosk is saying. The same words are already in
        // the answer above, so screen readers skip this copy.
        <div aria-hidden="true" className="flex items-start gap-3 bg-stone-950 px-4 py-2 sm:gap-4 sm:px-6 sm:py-3">
          <span className="mt-1 shrink-0 rounded-full border border-teal-100 px-3 py-0.5 text-sm font-semibold text-teal-100 sm:text-base">
            {t.speaking}
          </span>
          <p lang={caption.lang} dir={dirFor(caption.lang)} className="line-clamp-3 min-w-0 flex-1 text-lg leading-snug text-white sm:text-2xl">
            {caption.text}
          </p>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask(draft);
        }}
        className="flex flex-col gap-2 border-t border-stone-200 bg-white px-3 py-3 sm:px-6 sm:py-4"
      >
        <div className="flex gap-2 sm:gap-3">
          <MicButton {...micProps} />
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
            className="min-h-14 min-w-0 flex-1 rounded-full border-2 border-stone-300 bg-white px-4 text-lg sm:px-6 sm:text-xl placeholder:text-stone-500 focus:border-teal-700 focus:outline-none aria-invalid:border-amber-700"
          />
          <button
            type="submit"
            disabled={draft.trim() === "" || tooLong || pause !== null}
            className="min-h-14 shrink-0 rounded-full bg-teal-800 px-5 text-lg font-semibold text-white transition-colors hover:bg-teal-900 active:bg-teal-950 sm:px-8 sm:text-xl disabled:bg-stone-300 disabled:text-stone-500 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
          >
            {t.send}
          </button>
        </div>
        <p aria-live="polite" className="min-h-0 px-2 text-base text-stone-700 empty:hidden sm:px-6">
          {voiceStatus ?? ""}
        </p>
        {tooLong && (
          <p id="question-error" className="px-2 text-base text-amber-800 sm:px-6">
            {t.tooLong(MAX_QUESTION_CHARS)}
          </p>
        )}
        <QuotaLine lang={uiLang} refreshKey={quotaKey} />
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
          <div className="flex flex-col gap-6 p-4 sm:p-6">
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

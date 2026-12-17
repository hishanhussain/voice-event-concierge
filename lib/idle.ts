/**
 * Idle reset for the kiosk (M11). After 60 seconds with no touch, key or
 * speech, the kiosk clears everything from the last visitor and goes back to
 * the attract screen.
 *
 * "No speech" covers both sides: while the kiosk is talking, the mic is
 * listening or an answer is still streaming, the visitor is still there.
 * isBusy() is checked when the time is up; if it says busy, the countdown
 * starts again. The kiosk also pokes the timer when it stops talking, so the
 * 60 seconds count from the end of the answer.
 */

export const IDLE_TIMEOUT_MS = 60_000;

/** Events on the document that count as a visitor being there. */
export const ACTIVITY_EVENTS = ["pointerdown", "keydown", "input", "wheel"] as const;

export type IdleTimerOptions = {
  onIdle: () => void;
  timeoutMs?: number;
  /** True while the kiosk is speaking, listening or streaming an answer. */
  isBusy?: () => boolean;
};

export type IdleTimer = {
  /** Starts (or restarts) the countdown. */
  start(): void;
  /** Activity: restarts the countdown if it is running. */
  poke(): void;
  /** Stops without firing; poke() does nothing until start(). */
  stop(): void;
  readonly running: boolean;
};

export function createIdleTimer({ onIdle, timeoutMs = IDLE_TIMEOUT_MS, isBusy = () => false }: IdleTimerOptions): IdleTimer {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  function arm() {
    clearTimeout(handle);
    handle = setTimeout(fire, timeoutMs);
  }

  function fire() {
    handle = undefined;
    if (!running) return;
    if (isBusy()) {
      arm();
      return;
    }
    running = false;
    onIdle();
  }

  return {
    start() {
      running = true;
      arm();
    },
    poke() {
      if (running) arm();
    },
    stop() {
      running = false;
      clearTimeout(handle);
      handle = undefined;
    },
    get running() {
      return running;
    },
  };
}

type Listenable = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/** Pokes the timer on every touch, key, typed character or scroll on `target`. Returns the cleanup. */
export function watchActivity(target: Listenable, timer: Pick<IdleTimer, "poke">): () => void {
  const onActivity = () => timer.poke();
  const options = { capture: true, passive: true } as const;
  for (const type of ACTIVITY_EVENTS) target.addEventListener(type, onActivity, options);
  return () => {
    for (const type of ACTIVITY_EVENTS) target.removeEventListener(type, onActivity, options);
  };
}

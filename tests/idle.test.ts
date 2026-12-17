import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_EVENTS, createIdleTimer, IDLE_TIMEOUT_MS, watchActivity } from "@/lib/idle";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createIdleTimer", () => {
  it("defaults to 60 seconds", () => {
    expect(IDLE_TIMEOUT_MS).toBe(60_000);
  });

  it("fires once after 60 seconds with no activity", () => {
    const onIdle = vi.fn();
    const timer = createIdleTimer({ onIdle });
    timer.start();

    vi.advanceTimersByTime(59_999);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(timer.running).toBe(false);

    vi.advanceTimersByTime(5 * 60_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("does nothing until started", () => {
    const onIdle = vi.fn();
    const timer = createIdleTimer({ onIdle });
    timer.poke();
    vi.advanceTimersByTime(2 * 60_000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("restarts the full 60 seconds on every poke", () => {
    const onIdle = vi.fn();
    const timer = createIdleTimer({ onIdle });
    timer.start();

    vi.advanceTimersByTime(50_000);
    timer.poke();
    vi.advanceTimersByTime(50_000);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("never fires after stop", () => {
    const onIdle = vi.fn();
    const timer = createIdleTimer({ onIdle });
    timer.start();
    vi.advanceTimersByTime(30_000);
    timer.stop();
    timer.poke(); // a stopped timer ignores activity
    vi.advanceTimersByTime(5 * 60_000);
    expect(onIdle).not.toHaveBeenCalled();
    expect(timer.running).toBe(false);
  });

  it("waits while the kiosk is busy (speaking, listening or streaming), then gives a full 60 seconds", () => {
    const onIdle = vi.fn();
    let busy = true;
    const timer = createIdleTimer({ onIdle, isBusy: () => busy });
    timer.start();

    vi.advanceTimersByTime(3 * 60_000);
    expect(onIdle).not.toHaveBeenCalled();

    busy = false; // the answer finished at 3:00; the next check is at 4:00
    vi.advanceTimersByTime(60_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("can be started again after it fired", () => {
    const onIdle = vi.fn();
    const timer = createIdleTimer({ onIdle, timeoutMs: 1_000 });
    timer.start();
    vi.advanceTimersByTime(1_000);
    timer.start();
    vi.advanceTimersByTime(1_000);
    expect(onIdle).toHaveBeenCalledTimes(2);
  });
});

describe("watchActivity", () => {
  it("pokes the timer on touches, keys, typing and scrolls, and stops after cleanup", () => {
    const target = new EventTarget();
    const onIdle = vi.fn();
    const timer = createIdleTimer({ onIdle });
    timer.start();
    const stop = watchActivity(target, timer);

    for (const type of ACTIVITY_EVENTS) {
      vi.advanceTimersByTime(59_000);
      target.dispatchEvent(new Event(type));
    }
    expect(onIdle).not.toHaveBeenCalled();

    stop();
    vi.advanceTimersByTime(59_000);
    target.dispatchEvent(new Event("pointerdown")); // no longer heard
    vi.advanceTimersByTime(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });
});

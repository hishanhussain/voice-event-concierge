import { afterEach, describe, expect, it, vi } from "vitest";
import { getOnline, getServerOnline, subscribeOnline } from "@/lib/online";
import { UI_TEXT } from "@/lib/ui-text";

afterEach(() => vi.unstubAllGlobals());

describe("online state for the offline banner", () => {
  it("reads navigator.onLine, and counts as online with no navigator (server)", () => {
    vi.stubGlobal("navigator", { onLine: false });
    expect(getOnline()).toBe(false);
    vi.stubGlobal("navigator", { onLine: true });
    expect(getOnline()).toBe(true);
    expect(getServerOnline()).toBe(true);
  });

  it("calls back on online and offline events until unsubscribed", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const onChange = vi.fn();
    const stop = subscribeOnline(onChange);
    target.dispatchEvent(new Event("offline"));
    target.dispatchEvent(new Event("online"));
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
    target.dispatchEvent(new Event("offline"));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("has a calm offline message in both languages that points to the Help Desk", () => {
    expect(UI_TEXT.en.offline).toMatch(/Help Desk/);
    expect(UI_TEXT.ar.offline).toMatch(/مكتب المساعدة/);
    expect(UI_TEXT.en.offline).not.toMatch(/error|fail/i);
  });
});

import { describe, expect, it } from "vitest";
import { handoffUrl, looksPersonal, MAX_HANDOFF_URL_CHARS, readHandoff, readKioskFlag } from "@/lib/handoff";

const BASE = "https://concierge.example.com/?kiosk=1";

describe("handoffUrl", () => {
  it("carries only the question and its language, and drops the kiosk flag", () => {
    const href = handoffUrl(BASE, "  Where is lunch on day 1?  ", "en");
    expect(href).not.toBeNull();
    const url = new URL(href as string);
    expect(url.origin).toBe("https://concierge.example.com");
    expect(url.pathname).toBe("/");
    expect([...url.searchParams.keys()]).toEqual(["q", "lang"]);
    expect(url.searchParams.get("q")).toBe("Where is lunch on day 1?");
    expect(url.searchParams.get("lang")).toBe("en");
  });

  it("round-trips Arabic", () => {
    const q = "أين غرفة الصلاة؟";
    const url = new URL(handoffUrl(BASE, q, "ar") as string);
    expect(readHandoff(Object.fromEntries(url.searchParams))).toEqual({ question: q, lang: "ar" });
  });

  it("refuses questions with contact details", () => {
    expect(handoffUrl(BASE, "Email me at sara@example.com about the keynote", "en")).toBeNull();
    expect(handoffUrl(BASE, "Call me on +971 50 123 4567", "en")).toBeNull();
    expect(handoffUrl(BASE, "اتصل بي على ٠٥٠١٢٣٤٥٦٧", "ar")).toBeNull();
  });

  it("keeps session ids, booth codes, times and years", () => {
    expect(handoffUrl(BASE, "Where is D1-09 at 14:30 on 17 March 2027? Booth A04.", "en")).not.toBeNull();
  });

  it("refuses empty, over-long and too-big-for-a-QR questions", () => {
    expect(handoffUrl(BASE, "   ", "en")).toBeNull();
    expect(handoffUrl(BASE, "a".repeat(501), "en")).toBeNull();
    const longArabic = "أين ".repeat(60);
    expect(handoffUrl(BASE, longArabic, "ar")).toBeNull();
    const ok = handoffUrl(BASE, "a".repeat(400), "en");
    expect(ok && ok.length).toBeLessThanOrEqual(MAX_HANDOFF_URL_CHARS);
  });

  it("returns null for a bad base URL", () => {
    expect(handoffUrl("not a url", "Hi", "en")).toBeNull();
  });
});

describe("readHandoff", () => {
  it("reads q and lang, and detects the language when lang is missing or wrong", () => {
    expect(readHandoff({ q: "How much is parking?", lang: "en" })).toEqual({ question: "How much is parking?", lang: "en" });
    expect(readHandoff({ q: "أين جناح Lumen Displays؟" })).toEqual({ question: "أين جناح Lumen Displays؟", lang: "ar" });
    expect(readHandoff({ q: ["first", "second"] })?.question).toBe("first");
  });

  it("ignores missing, empty, too-long, personal or badly-tagged input", () => {
    expect(readHandoff({})).toBeNull();
    expect(readHandoff({ q: "  " })).toBeNull();
    expect(readHandoff({ q: "x".repeat(501) })).toBeNull();
    expect(readHandoff({ q: "my number is 0501234567" })).toBeNull();
    expect(readHandoff({ q: "Hi", lang: "fr" })).toBeNull();
  });
});

describe("looksPersonal and readKioskFlag", () => {
  it("spots emails and phone numbers only", () => {
    expect(looksPersonal("a.b@c.io")).toBe(true);
    expect(looksPersonal("050-123-4567")).toBe(true);
    expect(looksPersonal("Parking is AED 30, open 08:00-19:00")).toBe(false);
  });

  it("reads ?kiosk=1", () => {
    expect(readKioskFlag({ kiosk: "1" })).toBe(true);
    expect(readKioskFlag({ kiosk: "true" })).toBe(true);
    expect(readKioskFlag({ kiosk: "0" })).toBe(false);
    expect(readKioskFlag({})).toBe(false);
  });
});

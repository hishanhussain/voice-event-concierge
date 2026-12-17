import { describe, expect, it } from "vitest";
import { matchConfirmIntent, normalizeReply } from "@/lib/voice/confirmIntent";

describe("normalizeReply", () => {
  it("lowercases, drops punctuation and unifies Arabic spellings", () => {
    expect(normalizeReply("Yes, please!")).toBe("yes please");
    expect(normalizeReply("أيوة.")).toBe("ايوه");
    expect(normalizeReply("أكِّد")).toBe("اكد");
    expect(normalizeReply("إلغاء؟")).toBe("الغاء");
    expect(normalizeReply("Don’t")).toBe("don't");
  });
});

describe("matchConfirmIntent: yes", () => {
  it.each([
    "yes",
    "Yes.",
    "YES!",
    "yeah",
    "yep",
    "yes please",
    "Yes, book it.",
    "confirm",
    "Confirm the booking, please.",
    "book it",
    "sure, go ahead",
    "okay thanks",
    "yes yes",
    // Arabic, as Whisper writes it (with and without hamza and diacritics)
    "نعم",
    "نعم.",
    "أيوه",
    "ايوه",
    "أيوة",
    "أكيد",
    "تمام",
    "أكد",
    "أكِّد",
    "أكد الحجز",
    "نعم من فضلك",
    "أيوه، احجزه",
    "تمام وأكد",
    "موافق شكرا",
  ])("%s -> yes", (reply) => {
    expect(matchConfirmIntent(reply)).toBe("yes");
  });
});

describe("matchConfirmIntent: no", () => {
  it.each([
    "no",
    "No.",
    "nope",
    "no thanks",
    "No, thank you.",
    "cancel",
    "cancel it",
    "don't book it",
    "Never mind.",
    "not now",
    "لا",
    "لا شكرا",
    "لا، شكراً",
    "ألغِ",
    "إلغاء الحجز",
    "لا تحجز",
    "ما أبي",
  ])("%s -> no", (reply) => {
    expect(matchConfirmIntent(reply)).toBe("no");
  });
});

describe("matchConfirmIntent: unclear (asks again)", () => {
  it.each([
    // yes with something else: never guess
    "yes but not that one",
    "Yes, but the other one.",
    "yes, the afternoon one",
    "yes I want the workshop on day 2",
    "I said yes, I think",
    "yes no",
    "no, book it",
    "no, yes",
    "yes, cancel",
    "confirm? wait",
    // not an answer
    "maybe",
    "I don't know",
    "hmm",
    "what time is it?",
    "where is Hall B?",
    "book the other session",
    "please",
    "thanks",
    "",
    "   ",
    "?!",
    // English look-alikes
    "no problem", // means yes, but "no" + another word is not clear enough
    "yes sir I'd like that very much indeed thank you",
    "yesterday",
    "nobody",
    "notice",
    // Arabic
    "ممكن",
    "يمكن",
    "نعم بس مو هذي",
    "نعم لكن الثانية",
    "لا مانع",
    "لا، احجز الثانية",
    "أين القاعة B؟",
    "من فضلك",
  ])("%j -> unclear", (reply) => {
    expect(matchConfirmIntent(reply)).toBe("unclear");
  });
});

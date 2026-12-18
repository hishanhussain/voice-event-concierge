import { describe, expect, it } from "vitest";
import { detectLang, dirFor, hasArabicScript, normalizeArabicLetters, stripArabicDiacritics } from "@/lib/lang";

describe("detectLang", () => {
  it.each([
    ["Where is lunch on day 1?", "en"],
    ["أين غرفة الصلاة؟", "ar"],
    ["متى تفتح الأبواب يوم 17 مارس؟", "ar"],
    // Arabic diacritics (tashkeel) are still Arabic letters.
    ["أَيْنَ مَكْتَبُ المُسَاعَدَة؟", "ar"],
    // A spoken Arabic question with an English brand name stays Arabic.
    ["أين جناح Kiosklab؟", "ar"],
    ["وين Main Stage", "ar"],
    ["وين Startup Stage Hall B", "ar"],
    ["Qamar Analytics وين مكانهم", "ar"],
    // An English question that quotes one Arabic word stays English.
    ["How do I say شكرا to the speaker after the talk?", "en"],
    ["Where is the prayer room (غرفة الصلاة)?", "en"],
    // Whisper sometimes returns no punctuation and odd spacing.
    ["   where   is   parking   ", "en"],
    // Codes do not count either way.
    ["وين D1-09", "ar"],
    ["Where is SA02?", "en"],
    // Other Latin-script text is not Arabic.
    ["Où est le déjeuner ?", "en"],
    // Persian and Urdu use Arabic script.
    ["پارکینگ کجاست", "ar"],
  ] as const)("%s -> %s", (text, lang) => {
    expect(detectLang(text)).toBe(lang);
  });

  it("ignores the UI toggle when the question has letters", () => {
    expect(detectLang("Where is lunch?", "ar")).toBe("en");
    expect(detectLang("أين الغداء؟", "en")).toBe("ar");
  });

  it.each(["D1-09", "SA02 A03", "١٧", "?!", "", "   ", "12:30"])(
    "falls back to the UI toggle for text with no words, only codes or digits (%j)",
    (text) => {
      expect(detectLang(text, "ar")).toBe("ar");
      expect(detectLang(text, "en")).toBe("en");
      expect(detectLang(text)).toBe("en");
    },
  );
});

describe("hasArabicScript", () => {
  it("is true for Arabic letters and false for Arabic-Indic digits alone", () => {
    expect(hasArabicScript("قاعة")).toBe(true);
    expect(hasArabicScript("Hall B")).toBe(false);
    expect(hasArabicScript("١٧ مارس")).toBe(true);
    expect(hasArabicScript("١٧")).toBe(false);
  });
});

describe("dirFor", () => {
  it("is rtl for Arabic and ltr for English", () => {
    expect(dirFor("ar")).toBe("rtl");
    expect(dirFor("en")).toBe("ltr");
  });
});

describe("normalizeArabicLetters", () => {
  it("maps Persian and Urdu letter forms to Arabic and leaves the rest alone", () => {
    expect(normalizeArabicLetters("مطا الکلمات الختامیة")).toBe("مطا الكلمات الختامية");
    expect(normalizeArabicLetters("ہال B")).toBe("هال B");
    expect(normalizeArabicLetters("لمن ديسپليس")).toBe("لمن ديسبليس");
    expect(normalizeArabicLetters("أين جناح Lumen Displays؟")).toBe("أين جناح Lumen Displays؟");
  });
});

describe("stripArabicDiacritics", () => {
  it("removes tashkeel and tatweel, and leaves letters, digits and Latin text alone", () => {
    expect(stripArabicDiacritics("مَتَا الْكَلِمَاتِ الْكِتَامِيَاتِ")).toBe("متا الكلمات الكتاميات");
    expect(stripArabicDiacritics("الخِتَامِيَّةُ")).toBe("الختامية");
    expect(stripArabicDiacritics("القاعـــة")).toBe("القاعة");
    expect(stripArabicDiacritics("جناح B04 في Hall B، الساعة ١٢:٣٠")).toBe("جناح B04 في Hall B، الساعة ١٢:٣٠");
    expect(stripArabicDiacritics("Where is the café?")).toBe("Where is the café?");
  });
});

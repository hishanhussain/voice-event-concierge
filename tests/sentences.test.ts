import { describe, expect, it } from "vitest";
import {
  cleanForSpeech,
  createSentenceSplitter,
  ORPHEUS_MAX_CHARS,
  splitForTts,
  splitSentences,
  stripCitations,
} from "@/lib/voice/sentences";

/** Feeds text in the given chunks and returns every sentence, flushed at the end. */
function stream(chunks: string[]): { sentences: string[]; perPush: string[][] } {
  const splitter = createSentenceSplitter();
  const perPush = chunks.map((c) => splitter.push(c));
  return { sentences: [...perPush.flat(), ...splitter.flush()], perPush };
}

/** Feeds text one character at a time: the harshest chunking there is. */
function charByChar(text: string): string[] {
  return stream([...text]).sentences;
}

describe("stripCitations", () => {
  it("removes markers and the space before them", () => {
    expect(stripCitations("Hall B [1]. Lunch is at 12:30 [2][3].")).toBe("Hall B. Lunch is at 12:30.");
    expect(stripCitations("Room A [1, 2] and Room C [١].")).toBe("Room A and Room C.");
    expect(stripCitations("في القاعة B [1]، الطابق الأرضي [2].")).toBe("في القاعة B، الطابق الأرضي.");
  });

  it("leaves other brackets alone", () => {
    expect(stripCitations("Ask at the desk [Entrance 1].")).toBe("Ask at the desk [Entrance 1].");
  });
});

describe("splitSentences: English", () => {
  it("splits on . ! ? and strips markers", () => {
    expect(splitSentences("The keynote is in Hall A [1]. It starts at 09:30 [2]! Want to book? Yes.")).toEqual([
      "The keynote is in Hall A.",
      "It starts at 09:30!",
      "Want to book?",
      "Yes.",
    ]);
  });

  it("keeps a marker written after the full stop out of both sentences", () => {
    expect(splitSentences("It is in Hall B.[1] Doors open at 08:00.[2]")).toEqual([
      "It is in Hall B.",
      "Doors open at 08:00.",
    ]);
  });

  it("does not split decimals, times, versions, addresses or codes", () => {
    expect(splitSentences("Tickets cost AED 750.50 each. See dunebridge.ae for v2.1 details. Session D1-09 is at 13:30.")).toEqual([
      "Tickets cost AED 750.50 each.",
      "See dunebridge.ae for v2.1 details.",
      "Session D1-09 is at 13:30.",
    ]);
  });

  it("does not split after titles or before a lowercase word", () => {
    expect(splitSentences("Dr. Layla Haddad speaks at 3 p.m. in Hall B. Prof. Omar follows, e.g. on AI.")).toEqual([
      "Dr. Layla Haddad speaks at 3 p.m. in Hall B.",
      "Prof. Omar follows, e.g. on AI.",
    ]);
  });

  it("still ends a sentence on a one-letter hall name", () => {
    expect(splitSentences("Go to Hall B. Then turn left.")).toEqual(["Go to Hall B.", "Then turn left."]);
  });

  it("treats ?! and ... as one end, and keeps closing quotes and brackets", () => {
    expect(splitSentences('Really?! It says "Hall C." (Near Entrance 2.) Wait... then go.')).toEqual([
      "Really?!",
      'It says "Hall C."',
      "(Near Entrance 2.)",
      "Wait... then go.",
    ]);
  });

  it("splits list items and drops bullets, numbers and markdown", () => {
    expect(splitSentences("Two options:\n1. **Hall A** at 10:00 [1]\n2. Hall B at 11:00 [2]\n- *Ask* the desk")).toEqual([
      "Two options:",
      "Hall A at 10:00",
      "Hall B at 11:00",
      "Ask the desk",
    ]);
  });

  it("drops pieces with nothing to say", () => {
    expect(splitSentences("Hello. [1]. \n\n - \n Bye.")).toEqual(["Hello.", "Bye."]);
  });
});

describe("splitSentences: Arabic", () => {
  it("splits on ؟ . ! and keeps ، inside the sentence", () => {
    expect(splitSentences("الكلمة الرئيسية في القاعة A [1]، الساعة 09:30. هل تريد الحجز؟ تفضل!")).toEqual([
      "الكلمة الرئيسية في القاعة A، الساعة 09:30.",
      "هل تريد الحجز؟",
      "تفضل!",
    ]);
  });

  it("keeps Latin names, codes and times inside Arabic sentences", () => {
    expect(splitSentences("جناح Lumen Displays هو B04 في القاعة B [2]. يفتح الساعة 08:00 ص.")).toEqual([
      "جناح Lumen Displays هو B04 في القاعة B.",
      "يفتح الساعة 08:00 ص.",
    ]);
  });

  it("handles the Arabic semicolon and the Urdu full stop", () => {
    expect(splitSentences("المواقف في P1؛ السعر 30 درهم۔ شكرا")).toEqual(["المواقف في P1؛ السعر 30 درهم۔", "شكرا"]);
  });
});

describe("createSentenceSplitter: streaming", () => {
  it("gives the same sentences however the text is chunked", () => {
    const text =
      "The workshop D1-09 is in Room 2 [3]. It costs AED 0.00 and has 30 seats [3][4]! Shall I book it? " +
      "ورشة العمل في الغرفة 2 [1]، الساعة 13:30. هل أحجز لك؟";
    const whole = splitSentences(text);
    expect(charByChar(text)).toEqual(whole);
    expect(stream([text.slice(0, 37), text.slice(37, 90), text.slice(90)]).sentences).toEqual(whole);
    expect(whole).toHaveLength(5);
  });

  it("speaks a sentence as soon as the next word starts, before the stream ends", () => {
    const { perPush } = stream(["The talk is in Hall A", " [1].", " It", " starts at 10."]);
    expect(perPush).toEqual([[], [], ["The talk is in Hall A."], []]);
  });

  it("waits on a full stop until it knows it ends the sentence", () => {
    const { perPush, sentences } = stream(["Price: AED 750", ".", "50 for the day."]);
    expect(perPush).toEqual([[], [], []]);
    expect(sentences).toEqual(["Price: AED 750.50 for the day."]);
  });

  it("holds back a marker split across chunks", () => {
    const { sentences } = stream(["Lunch is in the Food Court [", "1", "]", ". Enjoy", "!"]);
    expect(sentences).toEqual(["Lunch is in the Food Court.", "Enjoy!"]);
  });

  it("releases a lone [ at the end as text", () => {
    expect(stream(["See desk [", "Entrance 1]."]).sentences).toEqual(["See desk [Entrance 1]."]);
  });

  it("cuts a long sentence at a comma so speech can start early", () => {
    const long =
      "The summit has two halls, a food court on the ground floor, prayer rooms near Entrance 2, " +
      "a quiet room on level 1, free Wi-Fi everywhere, and a Help Desk in the Entrance 1 lobby that is open all day";
    const splitter = createSentenceSplitter();
    const early = splitter.push(long);
    expect(early.length).toBeGreaterThan(0);
    const all = [...early, ...splitter.flush()];
    expect(all.join(" ")).toBe(long);
    for (const s of all) expect(s.length).toBeLessThanOrEqual(ORPHEUS_MAX_CHARS);
  });

  it("never cuts at the colon in a time", () => {
    const text = "x".repeat(150) + " starts 13:30 and ends 14:30 with more words after that time to pass the soft limit";
    const out = charByChar(text);
    expect(out.join(" ")).toContain("13:30");
    expect(out.join(" ")).toContain("14:30");
  });
});

describe("cleanForSpeech", () => {
  it("joins lines and spaces and drops markdown", () => {
    expect(cleanForSpeech("  **Note:**  doors\nopen [1] .")).toBe("Note: doors open.");
  });
  it("returns empty for punctuation only", () => {
    expect(cleanForSpeech(" [1] . - ")).toBe("");
  });
});

describe("splitForTts", () => {
  it("packs short sentences into one piece", () => {
    expect(splitForTts("Hall A. Then Hall B. Then lunch.")).toEqual(["Hall A. Then Hall B. Then lunch."]);
  });

  it("keeps every piece at or under 200 characters, breaking at commas then spaces", () => {
    const text = `${"word ".repeat(70).trim()}, and ${"more ".repeat(30).trim()}. ${"Arabic كلمة ".repeat(30).trim()}.`;
    const pieces = splitForTts(text);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(ORPHEUS_MAX_CHARS);
    expect(pieces.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
  });

  it("cuts a single over-long word hard", () => {
    const pieces = splitForTts("a".repeat(450), 200);
    expect(pieces.map((p) => p.length)).toEqual([200, 200, 50]);
  });

  it("strips markers before measuring", () => {
    expect(splitForTts("Hall A [1]. Hall B [2].")).toEqual(["Hall A. Hall B."]);
  });
});

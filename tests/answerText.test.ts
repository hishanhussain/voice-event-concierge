import { describe, expect, it } from "vitest";
import { cleanAnswerPiece, cleanAnswerText, createAnswerCleaner } from "@/lib/answerText";
import { citedNumbers } from "@/lib/stream";

/** Streams `pieces` through one cleaner, as /api/chat does for one model round. */
function stream(pieces: string[]): { sent: string[]; text: string } {
  const c = createAnswerCleaner();
  const sent = pieces.map((p) => c.push(p));
  sent.push(c.flush());
  return { sent, text: sent.join("") };
}

describe("cleanAnswerText", () => {
  it.each([
    ["Please tap **Confirm** or say **yes**.", "Please tap Confirm or say yes."],
    ["It is in __Hall B__, booth `B04`.", "It is in Hall B, booth B04."],
    ["The *Food Court* is open.", "The Food Court is open."],
    ["## Lunch\nIt is at 12:30 PM.", "Lunch\nIt is at 12:30 PM."],
    ["- Hall A\n* Hall B\n• Hall C", "Hall A\nHall B\nHall C"],
    ["Parking costs AED 30 a day【1】【5】.", "Parking costs AED 30 a day[1][5]."],
    ["See 【1, 2】 and 【１】.", "See [1, 2] and [1]."],
    ["Hall B 【3†L10-L12】.", "Hall B [3]."],
    ["غرفة الصلاة في القاعة B 【٢】.", "غرفة الصلاة في القاعة B [٢]."],
    ["يرجى النقر على **تأكيد**.", "يرجى النقر على تأكيد."],
  ])("%s", (input, expected) => {
    expect(cleanAnswerText(input)).toBe(expected);
  });

  it("leaves plain answers, times and ranges alone", () => {
    const plain = "The workshop runs from 01:30 PM to 03:00 PM in the Workshop Room [1]. Sessions D1-09 and D2-08 - both in English.";
    expect(cleanAnswerText(plain)).toBe(plain);
  });

  it("removes a dash only at the start of a line", () => {
    expect(cleanAnswerPiece("- 15:00 in Room 1", false)).toBe("- 15:00 in Room 1");
    expect(cleanAnswerPiece("- 15:00 in Room 1", true)).toBe("15:00 in Room 1");
  });

  it("fixed citations map to source cards", () => {
    expect(citedNumbers(cleanAnswerText("Hall B【1】, booth B04 【2†L1】."))).toEqual([1, 2]);
  });
});

describe("createAnswerCleaner (streamed)", () => {
  it("holds back a marker cut in two and sends the rest at once", () => {
    const { sent, text } = stream(["Tap *", "*Confirm*", "* now."]);
    expect(text).toBe("Tap Confirm now.");
    expect(sent[0]).toBe("Tap ");
    for (const s of sent) expect(s).not.toContain("*");
  });

  it("holds an open 【 until its 】 arrives", () => {
    const { sent, text } = stream(["Hall B 【", "1", "】."]);
    expect(sent.slice(0, 2)).toEqual(["Hall B ", ""]);
    expect(text).toBe("Hall B [1].");
  });

  it("lets a lone 【 go when no 】 follows", () => {
    expect(stream(["A 【 bracket"]).text).toBe("A 【 bracket");
  });

  it("removes a bullet split from its line", () => {
    expect(stream(["Two halls:\n", "-", " Hall A\n- Hall B"]).text).toBe("Two halls:\nHall A\nHall B");
  });

  it("keeps a range dash that starts a later piece", () => {
    expect(stream(["From 13:30 ", "- 15:00."]).text).toBe("From 13:30 - 15:00.");
  });

  it("sends plain text piece by piece without delay", () => {
    expect(stream(["Lunch is at ", "the Food Court."]).sent).toEqual(["Lunch is at ", "the Food Court.", ""]);
  });
});

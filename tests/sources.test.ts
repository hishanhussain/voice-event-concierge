import { describe, expect, it } from "vitest";
import { describeSource } from "@/lib/sources";

describe("describeSource", () => {
  it("labels each data file with its friendly name and reference", () => {
    expect(describeSource({ file: "agenda.csv", ref: "D1-09", content: "" }, "en")).toEqual({
      fileName: "Agenda",
      ref: "Session D1-09",
    });
    expect(describeSource({ file: "speakers.md", ref: "S11", content: "" }, "ar")).toEqual({
      fileName: "المتحدثون",
      ref: "المتحدث S11",
    });
    expect(describeSource({ file: "faqs.md", ref: "FAQ 9", content: "" }, "en").ref).toBe("Question 9");
    expect(
      describeSource({ file: "venue-guide.pdf", ref: "page 2: Getting around", content: "" }, "en").ref,
    ).toBe("Page 2 · Getting around");
  });

  it("shows an exhibitor's booth, not its id", () => {
    const content = "Exhibitor E14 · Lumen Displays · Hall B, booth B04\nLumen Displays (Hardware) is at booth B04 in Hall B.";
    expect(describeSource({ file: "exhibitors.csv", ref: "E14", content }, "ar")).toEqual({
      fileName: "العارضون",
      ref: "الجناح B04",
    });
    expect(describeSource({ file: "exhibitors.csv", ref: "E14", content: "no booth" }, "en").ref).toBe("Exhibitor E14");
  });

  it("falls back to the raw file and ref for unknown files", () => {
    expect(describeSource({ file: "other.txt", ref: "x", content: "" }, "en")).toEqual({ fileName: "other.txt", ref: "x" });
  });
});

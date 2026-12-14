import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAgenda, parseCsv } from "@/scripts/agenda";

const agendaCsv = readFileSync(resolve(__dirname, "../data/agenda.csv"), "utf8");

describe("parseAgenda on data/agenda.csv", () => {
  const sessions = parseAgenda(agendaCsv);

  it("reads all 22 sessions", () => {
    expect(sessions).toHaveLength(22);
  });

  it("gives seat_limit 30 to the two workshops and null to the rest", () => {
    const bookable = sessions.filter((s) => s.seat_limit !== null);
    expect(bookable.map((s) => [s.session_id, s.seat_limit])).toEqual([
      ["D1-09", 30],
      ["D2-08", 30],
    ]);
  });

  it("maps columns and splits speaker ids", () => {
    const panel = sessions.find((s) => s.session_id === "D1-06");
    expect(panel).toMatchObject({
      day: 1,
      date: "2027-03-17",
      start_time: "11:45",
      end_time: "12:30",
      room: "Main Stage (Hall A)",
      speaker_ids: ["S10", "S01"],
    });
    const lunch = sessions.find((s) => s.session_id === "D1-07");
    expect(lunch?.speaker_ids).toEqual([]);
  });
});

describe("parseCsv", () => {
  it("handles quotes, escaped quotes, commas and CRLF", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"'],
    ]);
  });
});

describe("parseAgenda errors", () => {
  it("rejects a wrong header", () => {
    expect(() => parseAgenda("id,title\nD1-01,x\n")).toThrow(/header/);
  });

  it("rejects a bad time with the line number", () => {
    const bad = agendaCsv.replace("D1-01,1,2027-03-17,09:00", "D1-01,1,2027-03-17,9am");
    expect(() => parseAgenda(bad)).toThrow(/line 2: start/);
  });
});

import { describe, expect, it } from "vitest";
import {
  citedNumbers,
  createSseParser,
  readChatStream,
  segmentAnswer,
  toChatEvent,
  type ChatEvent,
} from "@/lib/stream";

const passage = { n: 1, file: "agenda.csv", ref: "D1-07", content: "Lunch break", score: 0.03, similarity: 0.6 };
const done = {
  answer_kind: "llm",
  top_similarity: 0.6,
  timings: { embed_ms: 10, search_ms: 20, llm_first_token_ms: 300, total_ms: 900 },
  tokens: { input: 800, output: 40 },
  provider: "groq",
  model: "openai/gpt-oss-120b",
};

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A response body that delivers the given bytes in the given chunk sizes. */
function bodyFrom(bytes: Uint8Array, sizes: number[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      let at = 0;
      let i = 0;
      while (at < bytes.length) {
        const size = sizes[i++ % sizes.length];
        controller.enqueue(bytes.slice(at, at + size));
        at += size;
      }
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const e of readChatStream(body)) out.push(e);
  return out;
}

describe("createSseParser", () => {
  it("parses several events from one chunk", () => {
    const p = createSseParser();
    const out = p.feed(sse("text", { text: "a" }) + sse("text", { text: "b" }));
    expect(out).toEqual([
      { event: "text", data: '{"text":"a"}' },
      { event: "text", data: '{"text":"b"}' },
    ]);
  });

  it("holds a partial event until its blank line arrives", () => {
    const p = createSseParser();
    expect(p.feed("event: text\ndata: {\"te")).toEqual([]);
    expect(p.feed("xt\":\"hi\"}\n")).toEqual([]);
    expect(p.feed("\n")).toEqual([{ event: "text", data: '{"text":"hi"}' }]);
  });

  it("handles CRLF, comments and multi-line data", () => {
    const p = createSseParser();
    const out = p.feed(": keep-alive\r\nevent: x\r\ndata: one\r\ndata: two\r\n\r\n");
    expect(out).toEqual([{ event: "x", data: "one\ntwo" }]);
  });

  it("defaults the event name to message and ignores events with no data", () => {
    const p = createSseParser();
    expect(p.feed("event: lonely\n\ndata: hi\n\n")).toEqual([{ event: "message", data: "hi" }]);
  });

  it("end() flushes an event that had no final blank line", () => {
    const p = createSseParser();
    expect(p.feed("event: text\ndata: {\"text\":\"x\"}")).toEqual([]);
    expect(p.end()).toEqual([{ event: "text", data: '{"text":"x"}' }]);
  });
});

describe("toChatEvent", () => {
  it("validates known events", () => {
    expect(toChatEvent({ event: "sources", data: JSON.stringify({ passages: [passage] }) })).toEqual({
      type: "sources",
      data: { passages: [passage] },
    });
    expect(toChatEvent({ event: "done", data: JSON.stringify(done) })?.type).toBe("done");
    expect(toChatEvent({ event: "error", data: '{"code":"llm_failed","message":"Try again"}' })).toEqual({
      type: "error",
      data: { code: "llm_failed", message: "Try again" },
    });
  });

  it("returns null for unknown events, bad JSON and bad shapes", () => {
    expect(toChatEvent({ event: "ping", data: "{}" })).toBeNull();
    expect(toChatEvent({ event: "text", data: "{not json" })).toBeNull();
    expect(toChatEvent({ event: "text", data: '{"txt":"x"}' })).toBeNull();
    expect(toChatEvent({ event: "toString", data: "{}" })).toBeNull();
  });
});

describe("readChatStream", () => {
  const arabic = "الغداء في قاعة B من 12:30 إلى 13:30 [1].";
  const wire =
    sse("sources", { passages: [passage] }) +
    sse("text", { text: "Lunch is " }) +
    sse("text", { text: arabic }) +
    "event: ping\ndata: {}\n\n" +
    sse("done", done);
  const bytes = new TextEncoder().encode(wire);

  it("yields typed events in order and skips unknown ones", async () => {
    const events = await collect(bodyFrom(bytes, [bytes.length]));
    expect(events.map((e) => e.type)).toEqual(["sources", "text", "text", "done"]);
  });

  it("survives chunks that split lines and multi-byte Arabic characters", async () => {
    for (const sizes of [[1], [3], [7, 2, 5], [64]]) {
      const events = await collect(bodyFrom(bytes, sizes));
      const text = events.flatMap((e) => (e.type === "text" ? [e.data.text] : [])).join("");
      expect(text).toBe("Lunch is " + arabic);
      expect(events.at(-1)?.type).toBe("done");
    }
  });

  it("delivers a last event that is missing its blank line", async () => {
    const tail = new TextEncoder().encode(`event: text\ndata: {"text":"end"}`);
    expect(await collect(bodyFrom(tail, [5]))).toEqual([{ type: "text", data: { text: "end" } }]);
  });
});

describe("segmentAnswer", () => {
  it("turns [n] markers into cite segments", () => {
    expect(segmentAnswer("Lunch is in Hall B [1]. Parking is AED 30 [2][4].")).toEqual([
      { kind: "text", text: "Lunch is in Hall B" },
      { kind: "cite", n: 1 },
      { kind: "text", text: ". Parking is AED 30" },
      { kind: "cite", n: 2 },
      { kind: "cite", n: 4 },
      { kind: "text", text: "." },
    ]);
  });

  it("accepts comma lists, Arabic commas and Arabic-Indic digits", () => {
    const cites = (t: string) => segmentAnswer(t).flatMap((s) => (s.kind === "cite" ? [s.n] : []));
    expect(cites("x [1, 3]")).toEqual([1, 3]);
    expect(cites("س [٢، ٤]")).toEqual([2, 4]);
  });

  it("keeps times, ranges and codes as LTR runs", () => {
    const ltr = (t: string) => segmentAnswer(t).flatMap((s) => (s.kind === "ltr" ? [s.text] : []));
    expect(ltr("الغداء من 12:30 إلى 13:30 في الجناح B04.")).toEqual(["12:30", "13:30", "B04"]);
    expect(ltr("Session D1-09 runs 13:30-15:00 in Room 1.")).toEqual(["D1-09", "13:30-15:00"]);
    expect(ltr("من ١٢:٣٠ – ١٣:٣٠")).toEqual(["١٢:٣٠ – ١٣:٣٠"]);
    expect(ltr("Park in P1 next to Entrance 1; speaker S11.")).toEqual(["P1", "S11"]);
    // 12-hour times keep AM/PM (or ص/م) in the same left-to-right run.
    expect(ltr("Securing AI agents is at 03:30 PM in Room 1.")).toEqual(["03:30 PM"]);
    expect(ltr("From 01:30 PM to 03:00 PM.")).toEqual(["01:30 PM", "03:00 PM"]);
    expect(ltr("Doors open at 8:00am, lunch 12:30 p.m.")).toEqual(["8:00am", "12:30 p.m"]);
    expect(ltr("الجلسة الساعة 03:30 م في القاعة 1.")).toEqual(["03:30 م"]);
    expect(ltr("من 01:30 م إلى 03:00 م")).toEqual(["01:30 م", "03:00 م"]);
    expect(ltr("تبدأ 09:00 ص")).toEqual(["09:00 ص"]);
    // "م" that starts a word (من) is not a PM marker.
    expect(ltr("10:00 من فضلك")).toEqual(["10:00"]);
  });

  it("does not treat plain words, numbers or prices as LTR runs", () => {
    expect(segmentAnswer("AED 750 for 2 days, 4K wall, Wi-Fi.")).toEqual([
      { kind: "text", text: "AED 750 for 2 days, 4K wall, Wi-Fi." },
    ]);
  });

  it("holds back a marker cut off mid-stream, but only while streaming", () => {
    expect(segmentAnswer("Hall B [", { streaming: true })).toEqual([{ kind: "text", text: "Hall B " }]);
    expect(segmentAnswer("Hall B [1", { streaming: true })).toEqual([{ kind: "text", text: "Hall B " }]);
    expect(segmentAnswer("Hall B [1, ", { streaming: true })).toEqual([{ kind: "text", text: "Hall B " }]);
    expect(segmentAnswer("Hall B [1", { streaming: false })).toEqual([{ kind: "text", text: "Hall B [1" }]);
    expect(segmentAnswer("Hall B [1]", { streaming: true }).at(-1)).toEqual({ kind: "cite", n: 1 });
  });

  it("returns nothing for empty text", () => {
    expect(segmentAnswer("")).toEqual([]);
  });
});

describe("citedNumbers", () => {
  it("lists cited passages once, in first-cited order", () => {
    expect(citedNumbers("a [3] b [1][3] c [2, 1]")).toEqual([3, 1, 2]);
    expect(citedNumbers("no citations")).toEqual([]);
  });
});

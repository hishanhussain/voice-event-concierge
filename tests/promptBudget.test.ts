import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSystemPrompt, buildUserMessage, formatToolResult } from "@/lib/llm/prompts";
import { PASSAGE_COUNT, TOOL_ROUND_PASSAGES } from "@/lib/search";
import { TOOL_SPECS } from "@/lib/tools";
import { loadBookableSessions } from "@/lib/tools/data";
import { compactProposal } from "@/lib/tools/proposeBooking";

/**
 * Groq's free gpt-oss-120b allows 8,000 tokens a minute. Targets (counted
 * against the limit, i.e. input minus Groq's cached prompt prefix):
 *   a plain answer      under 2,500 input tokens
 *   a booking answer    under 3,500 input tokens, all rounds together
 * Tokens are estimated as characters / 4, which runs high for this English
 * text, so passing here leaves room. Check the real numbers in request_log
 * (input_tokens - cached_input_tokens).
 */
const tokens = (text: string) => Math.ceil(text.length / 4);

/** The longest FAQ answers in data/faqs.md as passages: the worst case for size. */
function passages(count: number) {
  const faqs = readFileSync(resolve(__dirname, "..", "data", "faqs.md"), "utf8")
    .split("\n## ")
    .slice(1)
    .map((s, i) => ({ ref: `FAQ ${i + 1}`, content: s }))
    .sort((a, b) => b.content.length - a.content.length)
    .slice(0, count);
  return faqs.map((f, i) => ({ n: i + 1, sourceFile: "faqs.md", sourceRef: f.ref, content: f.content }));
}

const system = buildSystemPrompt(loadBookableSessions());
const tools = JSON.stringify(TOOL_SPECS);
/** What Groq can cache: identical on every request. */
const prefix = tokens(system) + tokens(tools);

describe("prompt size against Groq's free per-minute tokens", () => {
  it("the system prompt has nothing that changes per request", () => {
    expect(buildSystemPrompt(loadBookableSessions())).toBe(system);
    expect(system).not.toMatch(/Answer in (English|Arabic)\./);
    expect(system).not.toMatch(/\[1\] \(/); // no passages
  });

  it("a plain answer stays under 2,500 input tokens", () => {
    const user = buildUserMessage("What passes are there and what do they include?", passages(PASSAGE_COUNT), "en");
    const total = prefix + tokens(user);
    expect(total).toBeLessThan(2_500);
  });

  it("a booking answer (both rounds) stays under 3,500 tokens counted against the limit", () => {
    const question = "Please book me a seat at the Prompt and eval clinic.";
    // Round 1: everything, as the first call of the minute may find nothing cached.
    const round1 = prefix + tokens(buildUserMessage(question, passages(PASSAGE_COUNT), "en"));
    // Round 2: the prefix is cached; only passages [1]-[3], the call and its trimmed result count.
    const user2 = buildUserMessage(question, passages(TOOL_ROUND_PASSAGES), "en");
    const call = JSON.stringify({ name: "propose_booking", arguments: { session_id: "D2-08" } });
    const result = formatToolResult({
      ok: true,
      passages: [
        {
          n: TOOL_ROUND_PASSAGES + 1,
          sourceFile: "agenda.csv",
          sourceRef: "D2-08",
          content: compactProposal(
            "6f1c2a9e-3b7d-4c55-9a0e-2d4b8f7e1a3c",
            { session_id: "D2-08", title: "Workshop: Prompt and eval clinic", start_time: "13:30", end_time: "15:00", room: "Workshop Room" },
            "2026-12-23T10:02:00.000Z",
          ),
        },
      ],
      note: "Booking card shown. Nothing is booked yet: never say the seat is booked, reserved or confirmed. Ask the visitor to tap Confirm or say yes within 2 minutes.",
    });
    const round2 = tokens(user2) + tokens(call) + tokens(result);
    expect(round1 + round2).toBeLessThan(3_500);
  });
});

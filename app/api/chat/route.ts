import "server-only";
import { z } from "zod";
import { embedQuery } from "@/lib/embed/provider";
import { EmbedError } from "@/lib/embed/types";
import { detectLang, stripArabicDiacritics, type Lang } from "@/lib/lang";
import {
  BUSY_ANSWER,
  buildSystemPrompt,
  buildUserMessage,
  formatToolResult,
  HELP_DESK_ANSWER,
} from "@/lib/llm/prompts";
import { getLlmProvider } from "@/lib/llm/provider";
import { LlmError, type LlmMessage, type LlmProvider, type ToolCall } from "@/lib/llm/types";
import { writeDebugLog } from "@/lib/debugLog";
import { getEnv } from "@/lib/env";
import { checkRateLimit } from "@/lib/ratelimit";
import { EVAL_SECRET_HEADER, evalSearchMode } from "@/lib/evalMode";
import { writeRequestLog, type AnswerKind, type RequestLogRow } from "@/lib/log";
import {
  isBelowGuard,
  searchPassages,
  searchQuery,
  topSimilarity,
  type Passage,
  type SearchMode,
} from "@/lib/search";
import { getSupabase } from "@/lib/supabase";
import { loadBookableSessions } from "@/lib/tools/data";
import { MAX_CALLS_PER_ROUND, MAX_TOOL_ROUNDS, runToolCall, TOOL_SPECS, type ToolOutcome } from "@/lib/tools";
import { proposeBooking } from "@/lib/tools/proposeBooking";
import type { ToolSource } from "@/lib/tools/types";

/**
 * POST /api/chat  { question, lang?, history?, stt_ms? }
 *
 * stt_ms: for a spoken question, the Whisper time /api/stt reported. It is
 * only logged (request_log.stt_ms), so one row holds the whole voice request.
 *
 * Answers with a server-sent event stream:
 *   event: sources  { passages: [{ n, file, ref, content, score, similarity }] }
 *   event: text     { text }                         (zero or more)
 *   event: booking_proposal    { proposal_id, session_id, title, day, date, start_time,
 *                                end_time, room, seat_limit, seats_left, expires_in_s }
 *   event: booking_unavailable { session_id, title, ..., reason: "full" | "not_needed" }
 *   event: done     { request_id, answer_kind, top_similarity, timings, tokens, provider, model, tool_calls, search }
 *   event: error    { code, message }                (on failure, last)
 *
 * Tool loop: the model may call the read-only tools in lib/tools for up to
 * MAX_TOOL_ROUNDS rounds; the next call must answer (tool_choice "none"). Each
 * tool result item becomes a numbered source after the search passages, and a
 * new `sources` event carries the whole list again (it replaces the earlier
 * one). Tool sources have score and similarity null. `tokens` add up every round.
 *
 * Booking: propose_booking saves a pending proposal (it cannot book) and this
 * route sends it to the screen as `booking_proposal`, or `booking_unavailable`
 * when the session is full or needs no booking. At most one booking card per
 * question. The route never writes `bookings`; only /api/bookings/confirm does.
 *
 * answer_kind says where the text came from:
 *   llm           the primary model answered from the passages
 *   llm_fallback  the primary hit a quota or billing error; the other provider answered
 *   help_desk     no passage reached MIN_TOP_SIMILARITY: the LLM was skipped and the
 *                 fixed Help Desk answer was sent (sources is then empty)
 *   busy          a free limit was hit and nothing could take over: the fixed "busy"
 *                 answer was sent (an embedding limit gives no sources event)
 * Fixed answers come as one text event in the question's language, so the
 * kiosk speaks them like any other answer.
 *
 * request_id names this request's request_log row; the kiosk sends it back to
 * /api/log with first_audio_ms once the answer starts to sound. The row is
 * written before the stream closes, so it exists by the time the kiosk, which
 * waits for the end of the stream, sends that.
 *
 * search is "hybrid", or "vector" when eval/run_eval.py asked for it with the
 * EVAL_SECRET header (lib/evalMode.ts); visitors always get hybrid.
 *
 * Rate limit (CLAUDE.md): RATE_LIMIT_PER_MIN requests a minute per IP, checked
 * first, before the body is read. Over it: JSON { error, code: "rate_limited" }
 * with status 429, and the kiosk asks the visitor to wait a moment.
 *
 * A bad body gets a JSON { error } with status 400 before any stream starts.
 * One request_log row is written per request, success or failure.
 */

const MAX_BODY_BYTES = 32_000;

const bodySchema = z.object({
  question: z.string().trim().min(1, "question is empty").max(500, "question is over 500 characters"),
  // The UI language toggle. The answer follows the question's language, not this.
  lang: z.enum(["en", "ar"]).optional(),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().trim().min(1).max(2_000),
      }),
    )
    .max(6, "history is limited to 6 turns")
    .default([]),
  stt_ms: z.number().int().min(0).max(120_000).optional(),
});

export type ChatErrorCode =
  | "rate_limited"
  | "billing"
  | "embed_failed"
  | "search_failed"
  | "llm_failed";

/** Visitor-facing errors. Quota and billing errors get BUSY_ANSWER instead. */
const ERROR_MESSAGES: Record<Exclude<ChatErrorCode, "rate_limited" | "billing">, Record<Lang, string>> = {
  embed_failed: {
    en: "Search is unavailable right now. Please try again.",
    ar: "البحث غير متاح الآن. يرجى المحاولة مرة أخرى.",
  },
  search_failed: {
    en: "Search is unavailable right now. Please try again.",
    ar: "البحث غير متاح الآن. يرجى المحاولة مرة أخرى.",
  },
  llm_failed: {
    en: "The answer could not be finished. Please try again.",
    ar: "تعذر إكمال الإجابة. يرجى المحاولة مرة أخرى.",
  },
};

function errorCode(err: unknown, stage: "embed" | "search" | "llm" | "tools"): ChatErrorCode {
  if (err instanceof LlmError || err instanceof EmbedError) {
    if (err.kind === "rate_limit") return "rate_limited";
    if (err.kind === "billing") return "billing";
  }
  if (stage === "embed") return "embed_failed";
  if (stage === "search") return "search_failed";
  return "llm_failed";
}

const encoder = new TextEncoder();
function sse(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** One numbered source as the screen gets it. Tool sources have no score or similarity. */
type SourceEntry = {
  n: number;
  file: string;
  ref: string;
  content: string;
  score: number | null;
  similarity: number | null;
};

/** Groq answers 400 tool_use_failed when the model writes a malformed tool call. */
function isToolUseFailure(err: unknown): boolean {
  return err instanceof LlmError && /tool_use_failed|tool call validation failed/i.test(err.message);
}

function addTokens(a: number | null, b: number | null): number | null {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
}

/** EVAL_SECRET is read only for a request that sends the eval header. */
function searchMode(headers: Headers): SearchMode {
  if (!headers.has(EVAL_SECRET_HEADER)) return "hybrid";
  let secret: string | undefined;
  try {
    secret = getEnv().EVAL_SECRET;
  } catch {
    secret = undefined;
  }
  return evalSearchMode(headers, secret);
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export async function POST(request: Request): Promise<Response> {
  const started = performance.now();

  if (!(await checkRateLimit("chat", request))) {
    return Response.json({ error: "too many requests, please wait a moment", code: "rate_limited" }, { status: 429 });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return jsonError(413, "body is too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return jsonError(400, "body must be JSON");
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }
  const { question, history } = parsed.data;
  // The question decides; the UI toggle only breaks a tie for text with no letters.
  const lang = detectLang(question, parsed.data.lang);
  const search = searchMode(request.headers);

  let llm: LlmProvider;
  try {
    llm = getLlmProvider();
  } catch (err) {
    // Misconfiguration (e.g. LLM_PROVIDER=anthropic with no key): tell the developer.
    console.error(err);
    return jsonError(500, err instanceof Error ? err.message : "LLM provider is not configured");
  }

  const log: RequestLogRow = {
    request_id: crypto.randomUUID(),
    lang,
    provider: llm.name,
    model: llm.model,
    input_tokens: null,
    output_tokens: null,
    stt_ms: parsed.data.stt_ms ?? null,
    embed_ms: null,
    search_ms: null,
    first_token_ms: null,
    total_ms: null,
    tool_calls: [],
    error: null,
    answer_kind: null,
    top_similarity: null,
  };
  const signal = request.signal;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      // For debug_log only (test deployments): the answer and sources as the kiosk received them.
      let answerText = "";
      let sentSources: { n: number; file: string; ref: string }[] = [];
      const send = (event: string, data: unknown) => {
        if (event === "text") answerText += (data as { text: string }).text;
        if (event === "sources") {
          sentSources = (data as { passages: { n: number; file: string; ref: string }[] }).passages.map(({ n, file, ref }) => ({
            n,
            file,
            ref,
          }));
        }
        if (!open) return;
        try {
          controller.enqueue(sse(event, data));
        } catch {
          open = false; // client went away
        }
      };
      let stage: "embed" | "search" | "llm" | "tools" = "embed";
      const done = (answerKind: AnswerKind) => {
        log.answer_kind = answerKind;
        log.total_ms = Math.round(performance.now() - started);
        send("done", {
          request_id: log.request_id,
          answer_kind: answerKind,
          top_similarity: log.top_similarity,
          timings: {
            embed_ms: log.embed_ms,
            search_ms: log.search_ms,
            llm_first_token_ms: log.first_token_ms,
            total_ms: log.total_ms,
          },
          tokens: { input: log.input_tokens, output: log.output_tokens },
          provider: log.provider,
          model: log.model,
          tool_calls: log.tool_calls,
          search,
        });
      };
      const fail = (code: ChatErrorCode, err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        const entry = `${signal.aborted ? "client_aborted" : code}: ${detail}`;
        // Keep the fallback note, if any, so the row shows both failures.
        log.error = (log.error ? `${log.error}; then ${entry}` : entry).slice(0, 500);
        console.error(`/api/chat ${stage} ${code}:`, detail);
        if (code === "rate_limited" || code === "billing") {
          send("text", { text: BUSY_ANSWER[lang] });
          done("busy");
        } else {
          log.total_ms = Math.round(performance.now() - started);
          send("error", { code, message: ERROR_MESSAGES[code][lang] });
        }
      };

      try {
        // Diacritics are dropped for search only; the model still sees the question as asked.
        const searchText = stripArabicDiacritics(searchQuery(question, history));
        const embedded = await embedQuery(searchText, { signal });
        log.embed_ms = embedded.ms;

        stage = "search";
        const searchStarted = performance.now();
        const passages: Passage[] = await searchPassages(embedded.embedding, searchText, { mode: search });
        log.search_ms = Math.round(performance.now() - searchStarted);
        log.top_similarity = topSimilarity(passages);

        if (isBelowGuard(passages)) {
          // Nothing in the data is close to the question: no LLM call, no sources.
          log.provider = null;
          log.model = null;
          send("sources", { passages: [] });
          send("text", { text: HELP_DESK_ANSWER[lang] });
          done("help_desk");
          return;
        }

        const sources: SourceEntry[] = passages.map((p) => ({
          n: p.n,
          file: p.sourceFile,
          ref: p.sourceRef,
          content: p.content,
          score: p.score,
          similarity: p.similarity,
        }));
        send("sources", { passages: sources });

        /** Numbers tool items after the existing sources; an item already listed keeps its number. */
        const addSources = (items: ToolSource[]) =>
          items.map((item) => {
            const existing = sources.find((x) => x.file === item.file && x.ref === item.ref);
            if (existing) return { n: existing.n, sourceFile: item.file, sourceRef: item.ref, content: item.content };
            const entry: SourceEntry = { n: sources.length + 1, ...item, score: null, similarity: null };
            sources.push(entry);
            return { n: entry.n, sourceFile: item.file, sourceRef: item.ref, content: item.content };
          });

        stage = "llm";
        const llmStarted = performance.now();
        let answerKind: AnswerKind = "llm";
        const system = buildSystemPrompt(lang, loadBookableSessions());
        const messages: LlmMessage[] = [...history, { role: "user", content: buildUserMessage(question, passages) }];
        const toolCtx = { supabase: getSupabase, signal };
        const toolCalls = log.tool_calls ?? [];
        let answered = "";
        let forceFinal = false;
        let bookingShown = false;

        const runCall = async (call: ToolCall, i: number): Promise<ToolOutcome> => {
          if (i >= MAX_CALLS_PER_ROUND) {
            return { ok: false, name: call.name, error: `At most ${MAX_CALLS_PER_ROUND} tool calls per turn.` };
          }
          if (call.name === proposeBooking.name && bookingShown) {
            return { ok: false, name: call.name, error: "A booking card is already on screen. Only one per question." };
          }
          const outcome = await runToolCall(call, toolCtx);
          const booking = outcome.ok ? outcome.result.booking : undefined;
          if (booking) {
            bookingShown = true;
            if (booking.kind === "proposal") send("booking_proposal", booking.proposal);
            else send("booking_unavailable", booking.info);
          }
          return outcome;
        };

        for (let round = 0; ; round++) {
          // After MAX_TOOL_ROUNDS rounds of tools, the next call must answer.
          const final = forceFinal || round >= MAX_TOOL_ROUNDS;
          let roundText = "";
          let calls: ToolCall[] = [];
          try {
            for await (const event of llm.stream({
              system,
              messages,
              tools: TOOL_SPECS,
              toolChoice: final ? "none" : "auto",
              signal,
            })) {
              if (event.type === "text") {
                log.first_token_ms ??= Math.round(performance.now() - llmStarted);
                roundText += event.text;
                send("text", { text: event.text });
              } else if (event.type === "tool_calls") {
                calls = event.calls;
              } else if (event.type === "fallback") {
                answerKind = "llm_fallback";
                log.provider = event.provider;
                log.model = event.model;
                log.error = `fallback: ${event.from} ${event.reason}: ${event.message}`.slice(0, 500);
              } else {
                log.input_tokens = addTokens(log.input_tokens, event.inputTokens);
                log.output_tokens = addTokens(log.output_tokens, event.outputTokens);
              }
            }
          } catch (err) {
            // A malformed tool call: answer from the passages instead of failing.
            if (!final && roundText === "" && isToolUseFailure(err) && !signal.aborted) {
              console.warn("/api/chat tool_use_failed; answering without tools:", (err as Error).message.slice(0, 300));
              forceFinal = true;
              continue;
            }
            throw err;
          }
          answered += roundText;
          if (final || calls.length === 0) break;

          stage = "tools";
          messages.push({ role: "assistant", content: roundText, toolCalls: calls });
          const before = sources.length;
          for (const [i, call] of calls.entries()) {
            toolCalls.push(call.name.slice(0, 40));
            const outcome = await runCall(call, i);
            const content = outcome.ok
              ? formatToolResult({ ok: true, passages: addSources(outcome.result.sources), note: outcome.result.note })
              : formatToolResult(outcome);
            messages.push({ role: "tool", toolCallId: call.id, name: call.name, content });
          }
          if (sources.length > before) send("sources", { passages: sources });
          stage = "llm";
        }

        // The model said nothing at all (e.g. it kept asking for tools): never leave the visitor in silence.
        if (answered.trim() === "") send("text", { text: HELP_DESK_ANSWER[lang] });

        done(answerKind);
      } catch (err) {
        fail(errorCode(err, stage), err);
      } finally {
        await Promise.all([
          writeRequestLog(log),
          writeDebugLog({
            kind: "chat",
            lang,
            request_id: log.request_id,
            question,
            answer: answerText,
            answer_kind: log.answer_kind ?? null,
            top_similarity: log.top_similarity ?? null,
            sources: sentSources,
            error: log.error,
          }),
        ]);
        if (open) controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

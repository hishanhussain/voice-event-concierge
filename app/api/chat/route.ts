import "server-only";
import { z } from "zod";
import { embedQuery } from "@/lib/embed/provider";
import { EmbedError } from "@/lib/embed/types";
import { detectLang, type Lang } from "@/lib/lang";
import {
  BUSY_ANSWER,
  buildSystemPrompt,
  buildUserMessage,
  HELP_DESK_ANSWER,
} from "@/lib/llm/prompts";
import { getLlmProvider } from "@/lib/llm/provider";
import { LlmError, type LlmProvider } from "@/lib/llm/types";
import { writeRequestLog, type AnswerKind, type RequestLogRow } from "@/lib/log";
import { isBelowGuard, searchPassages, topSimilarity, type Passage } from "@/lib/search";

/**
 * POST /api/chat  { question, lang?, history? }
 *
 * Answers with a server-sent event stream:
 *   event: sources  { passages: [{ n, file, ref, content, score, similarity }] }
 *   event: text     { text }                         (zero or more)
 *   event: done     { answer_kind, top_similarity, timings, tokens, provider, model }
 *   event: error    { code, message }                (on failure, last)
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

function errorCode(err: unknown, stage: "embed" | "search" | "llm"): ChatErrorCode {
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

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export async function POST(request: Request): Promise<Response> {
  const started = performance.now();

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

  let llm: LlmProvider;
  try {
    llm = getLlmProvider();
  } catch (err) {
    // Misconfiguration (e.g. LLM_PROVIDER=anthropic with no key): tell the developer.
    console.error(err);
    return jsonError(500, err instanceof Error ? err.message : "LLM provider is not configured");
  }

  const log: RequestLogRow = {
    lang,
    provider: llm.name,
    model: llm.model,
    input_tokens: null,
    output_tokens: null,
    embed_ms: null,
    search_ms: null,
    first_token_ms: null,
    total_ms: null,
    error: null,
    answer_kind: null,
    top_similarity: null,
  };
  const signal = request.signal;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: string, data: unknown) => {
        if (!open) return;
        try {
          controller.enqueue(sse(event, data));
        } catch {
          open = false; // client went away
        }
      };
      let stage: "embed" | "search" | "llm" = "embed";
      const done = (answerKind: AnswerKind) => {
        log.answer_kind = answerKind;
        log.total_ms = Math.round(performance.now() - started);
        send("done", {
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
        const embedded = await embedQuery(question, { signal });
        log.embed_ms = embedded.ms;

        stage = "search";
        const searchStarted = performance.now();
        const passages: Passage[] = await searchPassages(embedded.embedding, question);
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

        send("sources", {
          passages: passages.map((p) => ({
            n: p.n,
            file: p.sourceFile,
            ref: p.sourceRef,
            content: p.content,
            score: p.score,
            similarity: p.similarity,
          })),
        });

        stage = "llm";
        const llmStarted = performance.now();
        let answerKind: AnswerKind = "llm";
        for await (const event of llm.stream({
          system: buildSystemPrompt(lang),
          messages: [...history, { role: "user", content: buildUserMessage(question, passages) }],
          signal,
        })) {
          if (event.type === "text") {
            log.first_token_ms ??= Math.round(performance.now() - llmStarted);
            send("text", { text: event.text });
          } else if (event.type === "fallback") {
            answerKind = "llm_fallback";
            log.provider = event.provider;
            log.model = event.model;
            log.error = `fallback: ${event.from} ${event.reason}: ${event.message}`.slice(0, 500);
          } else {
            log.input_tokens = event.inputTokens;
            log.output_tokens = event.outputTokens;
          }
        }

        done(answerKind);
      } catch (err) {
        fail(errorCode(err, stage), err);
      } finally {
        await writeRequestLog(log);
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

# CLAUDE.md: Voice Event Concierge Kiosk

This file is read by Claude Code at the start of every session. Keep it short and true. `PLAN.md` holds the ordered milestones; work on one milestone at a time.

## What this project is

A kiosk web app for a made-up tech event, the **Dunebridge Tech Summit 2027** (17 and 18 March 2027, Gulf Standard Time). A visitor taps a mic, asks a question aloud in **English or Arabic**, and the kiosk:

1. turns speech into text (Groq Whisper),
2. finds the right passages in the event data with **hybrid search** (vectors + keywords in Supabase),
3. answers with **Groq's free model** (`openai/gpt-oss-120b`; Claude Haiku 5.5 is a switchable option), in the visitor's language, with **numbered sources**,
4. speaks the answer sentence by sentence while it streams,
5. can **book a session** by voice, but only after the visitor hears the details read back and confirms.

It is a portfolio project for AI engineering roles, so the eval numbers, latency figures, architecture diagram and README matter as much as the features.

## The no-spend rule (read this first)

The whole project must run at **$0**. There is no Anthropic credit on this account (checked 15 Dec 2026), so Groq's free model is the live LLM. The Anthropic code path stays, mocked in tests, for later.

- Never add a card, start a paid plan or a trial that needs a card, or turn on pay-as-you-go anywhere.
- Never call a model or endpoint that is paid-only. If a provider returns a billing or quota error, stop and tell the developer; do not work around it.
- Every external call must go through the provider switch in `lib/llm/` or `lib/embed/`, so a hit limit can move to the free fallback with one env var.
- Calls in tests use mocks. Real API calls happen only in `eval/` and in manual checks.
- The LLM judge in `eval/` uses a free Groq model (`qwen/qwen3.8-27b`), not Claude. Groq's free limits are per model, so the judge does not use up the answer model's 100 requests a day.
- Public routes are rate-limited per IP and capped in size (see Conventions).

## Stack and free-tier limits

Limits read on 9 Dec 2026 from each provider's own pages, except what was measured: the two Groq LLM rows on 21 Dec 2026 (from Groq's 429 errors and rate-limit headers) and Voyage's per-minute limit on 15 Dec 2026. Recheck when creating an account.

| Job | Service (free) | Limit that matters | Fallback (free) |
| --- | --- | --- | --- |
| Speech to text, EN + AR | Groq `whisper-large-v3-turbo` | about 20 req/min, 2,000 req/day, 7,200 audio s/hour (exact numbers on the Groq Limits page) | Browser Web Speech API (`en-US`, `ar-AE`) |
| Text to speech | Browser `speechSynthesis` | Arabic voice depends on device and browser | Groq Orpheus `canopylabs/orpheus-v1-english`, `canopylabs/orpheus-arabic-saudi`: 200 chars per request, about 100 req/day, WAV only |
| LLM | Groq `openai/gpt-oss-120b` | 100 req/day, 8,000 tokens/min. The daily limit refills gradually (about 1 request every 14 min), so it is back in full about 24 h after use. A tool answer is 2 requests and about 5.5K tokens | Wait for retry-after and retry once if it is 6 s or less; then Claude Haiku 5.5 (`claude-haiku-5-5`), only if Anthropic credit is added later; otherwise the daily-limit or per-minute-limit card (a friendly "busy" answer for anything else) |
| Eval judge | Groq `qwen/qwen3.8-27b` | 100 req/day, 8,000 tokens/min, 1,000 output tokens/min (so thinking is off) | none needed |
| Embeddings | Voyage `voyage-4` (1024 dims) | 200M free tokens; dataset is under 10K tokens. Without a card on file: 3 req/min and 10K tokens/min (measured 15 Dec 2026), one embedding per question | Cached query embeddings, then keyword-only search on a 429; Cloudflare Workers AI `@cf/baai/bge-m3` (1024 dims), 10,000 Neurons/day |
| DB, vectors, bookings | Supabase Free (Postgres + pgvector + full-text) | 500 MB, 2 projects, pauses after 7 days of low activity | none needed |
| Hosting | Vercel Hobby, Next.js | 1M function calls, 100 GB transfer a month, 5 min max per function | Cloudflare Workers |
| CI and keep-alive | GitHub Actions (public repo) | free for public repos | none needed |

Both embedding models are 1024-dimensional, so the table does not change when switching, but **re-run ingest after switching**: vectors from different models must never be mixed.

## Tech and versions

- **App:** Next.js (App Router), TypeScript in strict mode, Tailwind CSS, npm.
- **LLM SDKs:** `@anthropic-ai/sdk` for Claude, `groq-sdk` for Groq. Streaming everywhere.
- **Validation:** `zod` for tool inputs, API bodies and env vars.
- **DB client:** `@supabase/supabase-js`, used **only on the server** with the service role key.
- **Tests:** Vitest for TypeScript, `pytest` for Python.
- **Python:** 3.12 with `uv`, for `ingest/` and `eval/` only.
- **Fonts:** an Arabic web font (IBM Plex Sans Arabic or Noto Sans Arabic) via `next/font`.

## Folder layout

```
.
├── CLAUDE.md, PLAN.md, README.md
├── data/                     # event data, read-only: agenda.csv, speakers.md, exhibitors.csv, faqs.md, venue-guide.pdf
├── app/
│   ├── page.tsx              # the kiosk screen
│   ├── layout.tsx            # fonts, dir handling
│   └── api/
│       ├── chat/route.ts     # search + LLM + tools, streams the answer
│       ├── stt/route.ts      # audio clip -> text (Groq Whisper)
│       ├── tts/route.ts      # text -> WAV (Groq Orpheus), optional voice
│       ├── bookings/confirm/route.ts   # the ONLY place a booking is written
│       ├── log/route.ts      # client timing beacon (first audio, etc.)
│       └── health/route.ts   # used by the keep-alive job
├── components/               # Kiosk, MicButton, AnswerView, SourceCard, BookingCard, AttractScreen, LanguageToggle, HandoffQR
├── lib/
│   ├── env.ts                # zod-checked env vars
│   ├── llm/                  # provider.ts (switch), anthropic.ts, groq.ts, prompts.ts
│   ├── embed/                # provider.ts, voyage.ts, cloudflare.ts
│   ├── search.ts             # calls the hybrid_search SQL function
│   ├── tools/                # find_sessions, find_exhibitor, get_directions, propose_booking
│   ├── lang.ts               # language detection helpers
│   ├── ratelimit.ts          # per-IP limit backed by Supabase
│   ├── log.ts                # request_log writes
│   └── voice/                # recorder.ts, webSpeech.ts, speak.ts, sentences.ts, confirmIntent.ts
├── supabase/migrations/      # numbered SQL files
├── ingest/                   # Python: read data/, chunk, embed, upsert
├── eval/                     # Python: questions.jsonl, audio/, run_eval.py, results/, report.md
├── tests/                    # Vitest tests
├── docs/architecture.md      # diagram + request flow
└── .github/workflows/        # ci.yml, keepalive.yml
```

## Architecture in one paragraph

The browser only records audio and speaks. `/api/stt` turns a clip into text. `/api/chat` embeds the question, runs `hybrid_search` in Supabase (vector top 20 and full-text top 20 merged with reciprocal rank fusion, k = 60). If no passage reaches `MIN_TOP_SIMILARITY`, it skips the LLM and sends the fixed Help Desk answer; otherwise it sends the top 6 passages to the LLM with four tools, and streams the answer back. The browser splits the stream into sentences and speaks each one as soon as it is complete. Bookings are two-step: the model can only call `propose_booking`, which saves a pending proposal and returns it to the screen; the booking is written only by `/api/bookings/confirm`, after the visitor taps Confirm or says yes. The LLM never writes to the database.

## Data model (Supabase)

- `chunks`: id, source_file, source_ref (row id, FAQ number, PDF page), lang, content, embedding `vector(1024)`, fts `tsvector` (built with the **`simple`** config so Arabic is not stemmed wrongly), created_at.
- `sessions`: session_id (e.g. `D1-09`), day, date, start_time, end_time, title, track, room, speaker_ids, description, seat_limit (null = no booking needed; 30 for the two workshops).
- `booking_proposals`: id (uuid), session_id, created_at, expires_at (2 minutes), status (`pending`, `confirmed`, `expired`).
- `bookings`: id, session_id, booking_code (6 chars, unambiguous letters and digits), created_at.
- `request_log`: id, created_at, lang, provider, model, input_tokens, output_tokens, stt_ms, embed_ms, search_ms, first_token_ms, total_ms, first_audio_ms, tool_calls, answer_kind (`llm`, `llm_fallback`, `help_desk`, `busy`, `daily_limit`, `minute_limit`), top_similarity, error, and since migration 0007 llm_retries, cached_input_tokens, embed_source (`voyage`, `cloudflare`, `cache`, `keyword_only`). No audio, no transcript text, no IP. A Groq daily-limit error starts with `groq_daily_limit`.
- `debug_log` (test only, migration 0006): what Whisper heard with its language scores, and each question with its full answer. Written only when `DEBUG_LOG=1` (`lib/debugLog.ts`), on for localhost and Vercel Preview only; off on Production since M15 (21 Dec 2026), because it stores what visitors say. Rows are deleted after 7 days. This is the one exception to "no transcript text", for checking voice tests word by word.
- `rate_limits`: key, window_start, count.
- `query_embedding_cache` (0007): key (sha256 of `<provider>:<model>:<normalised question>`; the question itself is never stored), embedding `vector(1024)`, created_at, last_used_at, hits. Filled by `/api/chat` and `npm run warm-cache`.
- `llm_quota` (0007): one row per model, written from Groq's `x-ratelimit-*` headers on every response (never estimated): daily_limit, remaining, reset_seconds, minute_token_limit, minute_tokens_remaining, minute_reset_seconds, read_at. Read by `GET /api/quota`.
- SQL functions: `hybrid_search(query_embedding, query_text, match_count)` (returns the RRF `score` and the cosine `similarity` per passage), `confirm_booking(proposal_id)` (one transaction: checks proposal is pending and unexpired, checks seats left, inserts booking, marks proposal confirmed), `hit_rate_limit(key, window_seconds, max_hits)`, `keyword_search(query_text, match_count default 6)` (0007: the full-text half of hybrid_search, similarity null; used when Voyage answers 429).

Row Level Security is on for every table with no public policies; only the server (service role) reads and writes.

## Conventions

- TypeScript strict, no `any`. Server-only code imports `server-only`.
- API keys are read only on the server. Nothing secret gets a `NEXT_PUBLIC_` prefix.
- Every route validates its body with zod and returns `{ error }` with a proper status on failure.
- Caps: audio clip at most 15 s and 2 MB; text question at most 500 characters; answer at most 250 output tokens; rate limit 10 requests per minute per IP on `/api/chat`, `/api/stt` and `/api/tts`.
- The answer always comes back in the language of the question. Arabic UI uses `dir="rtl"`; mixed text uses `dir="auto"` per message.
- Citations use `[1]`, `[2]` markers that map to the passages sent to the model, in order. The UI turns them into source cards.
- The "I don't know" rule: if the passages do not contain the answer, the model says so in the visitor's language and points to the Help Desk in the Entrance 1 lobby. It never guesses times, prices, names or rooms.
- Keep prompts in `lib/llm/prompts.ts`, never inline in routes.
- Small commits with clear messages, one milestone per branch, merge when its acceptance checks pass.
- Do not edit files in `data/`.

## Environment variables

Copy `.env.example` to `.env.local` and fill in your own keys. Never commit `.env.local`.

```
# LLM
LLM_PROVIDER=groq                      # groq | anthropic
ANTHROPIC_API_KEY=                     # optional; leave empty (no credit)
ANTHROPIC_MODEL=claude-haiku-5-5
GROQ_API_KEY=
GROQ_LLM_MODEL=openai/gpt-oss-120b
GROQ_JUDGE_MODEL=qwen/qwen3.8-27b       # eval judge: a different free model, own daily limit

# Speech
GROQ_STT_MODEL=whisper-large-v3-turbo
GROQ_TTS_EN_MODEL=canopylabs/orpheus-v1-english
GROQ_TTS_AR_MODEL=canopylabs/orpheus-arabic-saudi
TTS_PROVIDER=browser                   # browser | orpheus

# Embeddings
EMBEDDINGS_PROVIDER=voyage             # voyage | cloudflare
VOYAGE_API_KEY=
VOYAGE_MODEL=voyage-4
VOYAGE_BASE_URL=https://ai.mongodb.com/v1   # key made in MongoDB Atlas; https://api.voyageai.com/v1 for a Voyage dashboard key
CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=

# Supabase (server only)
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=

# App
NEXT_PUBLIC_SITE_URL=http://localhost:3000
RATE_LIMIT_PER_MIN=10
EVAL_SECRET=                           # long random string; lets eval/ pick vector or hybrid search
DEBUG_LOG=                             # test only: 1 keeps transcripts and answers in debug_log (7 days); never on Production
GROQ_FORCE_DAILY_LIMIT=                # dev only: 1 fakes Groq's daily 429 to show the limit card; ignored unless NODE_ENV=development
NEXT_PUBLIC_DEMO_VIDEO_URL=            # optional: demo video linked from the daily-limit card (hidden if empty)
```

## Commands

```
npm run dev            # Next.js on http://localhost:3000
npm run build          # production build
npm run lint           # ESLint
npm run typecheck      # tsc --noEmit
npm test               # Vitest
npm run warm-cache     # embed the suggested and eval questions into query_embedding_cache (one Voyage call every 21 s)

npx supabase db push   # apply migrations (or paste SQL into the Supabase SQL editor)

cd ingest && uv run ingest.py            # embed data/ into Supabase
cd eval && uv run run_eval.py            # full eval, writes eval/results/<date>.json
cd eval && uv run run_eval.py --quick    # 10-question smoke eval (used in CI)
```

## Definition of done for any change

1. `npm run typecheck`, `npm run lint` and `npm test` pass.
2. No new paid service, no secret in client code, no edit to `data/`.
3. If behaviour changed, the matching acceptance check in `PLAN.md` still passes.

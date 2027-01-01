# PLAN.md: Voice Event Concierge Kiosk

16 milestones, each sized for about one 2-hour evening. Do them in order: each one builds on the last. Every milestone has the tasks, the files it touches, the checks that prove it is done, and a prompt to paste into Claude Code to start it.

**How to use this file**

1. Put `CLAUDE.md` and `PLAN.md` in the root of a new, empty repo.
2. Open Claude Code in that folder.
3. Paste the prompt under the milestone you are on. Claude Code works through it and stops at the acceptance checks.
4. Tick the milestone below, commit, and start the next one in a fresh Claude Code session (`/clear`) so each starts clean.

**Accounts are yours to create.** Claude Code should never sign up, add billing or accept terms for you. Each milestone says which free account you need before you start it.

## Progress

- [x] M1 Setup
- [x] M2 Data and schema
- [x] M3 Ingestion
- [x] M4 Hybrid search and first answer
- [x] M5 Answer rules and provider switch
- [x] M6 Chat screen
- [x] M7 Search tools
- [x] M8 Booking
- [x] M9 Voice in
- [x] M10 Voice out
- [x] M11 Kiosk mode
- [x] M12 Eval set
- [x] M13 Eval script
- [x] M14 Fix, compare and measure latency
- [x] M15 Harden and ship
- [ ] M16 README, video and portfolio

---

## M1 Setup

**Before you start (you do these):** create a GitHub account if needed, a **Vercel** account (Hobby, no card), a **Groq** account (free plan, no card) and a **Supabase** account with one Free project. Download `event-data.zip` from your main Claude chat's files (`event-concierge/`) and unzip it into `data/`.

**Goal:** an empty Next.js app deployed to Vercel, with env checking and a health route.

**Tasks**
- Scaffold Next.js (App Router) with TypeScript strict, Tailwind and ESLint, using the folder layout in CLAUDE.md (no `src/`).
- Add scripts `typecheck` and `test`; add Vitest with one passing sample test.
- `lib/env.ts`: zod schema for every variable in CLAUDE.md; server code imports it; fail fast with a clear message.
- `.env.example` with every variable and no values; `.gitignore` covers `.env*.local`.
- `app/api/health/route.ts` returns `{ ok: true }`.
- A placeholder kiosk page with the event name in English and Arabic.
- `scripts/voices.html`: a static page that lists `speechSynthesis.getVoices()` grouped by language, so you can check which Arabic voices your kiosk browser has.

**Files:** `package.json`, `tsconfig.json`, `app/layout.tsx`, `app/page.tsx`, `app/api/health/route.ts`, `lib/env.ts`, `.env.example`, `vitest.config.ts`, `tests/sample.test.ts`, `scripts/voices.html`, `.gitignore`.

**Acceptance checks**
- `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` all pass.
- `curl localhost:3000/api/health` returns `{"ok":true}`.
- The repo is pushed to a public GitHub repo and the Vercel URL shows the placeholder page.
- You opened `scripts/voices.html` in Chrome and in Edge and noted which Arabic voices exist (write them in `docs/voices.md`).

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on milestone M1 Setup. Do every task in M1 exactly as written: scaffold the Next.js app with TypeScript strict, Tailwind, ESLint and Vitest, add lib/env.ts with a zod schema for every env var listed in CLAUDE.md, write .env.example with empty values, add the /api/health route, a placeholder kiosk page in English and Arabic, and scripts/voices.html that lists speechSynthesis voices by language. Do not sign up for anything or add any paid package. When done, run typecheck, lint, test and build, fix anything that fails, then show me the M1 acceptance checks and which ones I still need to do by hand (GitHub push, Vercel deploy, checking voices).
```

---

## M2 Data and schema

**Goal:** the Supabase schema exists and the agenda is loaded into `sessions`.

**Tasks**
- `supabase/migrations/0001_init.sql`: enable `vector`; create `chunks`, `sessions`, `booking_proposals`, `bookings`, `request_log`, `rate_limits` exactly as in CLAUDE.md's data model; indexes (HNSW on `embedding` with cosine, GIN on `fts`, btree on `chunks.source_file`); RLS on for every table with no public policies.
- `fts` is a generated column: `to_tsvector('simple', content)`.
- `seat_limit` is 30 for `D1-09` and `D2-08`, null for everything else.
- `supabase/migrations/0002_functions.sql`: `hybrid_search`, `confirm_booking`, `hit_rate_limit` as described in CLAUDE.md. `hybrid_search` takes the query embedding, the raw query text and `match_count`, takes the top 20 from each of vector and full-text search, and merges with reciprocal rank fusion (k = 60). It returns id, source_file, source_ref, content and the fused score.
- `confirm_booking` locks the session row, counts confirmed bookings, refuses when full or when the proposal is expired or not pending, and returns the booking code.
- `scripts/load_sessions.ts` (or SQL seed) loads `data/agenda.csv` into `sessions`.
- `lib/supabase.ts`: a server-only client with the service role key.

**Files:** `supabase/migrations/0001_init.sql`, `supabase/migrations/0002_functions.sql`, `supabase/seed.sql` or `scripts/load_sessions.ts`, `lib/supabase.ts`.

**Acceptance checks**
- Migrations apply cleanly on the Supabase project (CLI or SQL editor).
- `select count(*) from sessions` returns 22; `D1-09` and `D2-08` have `seat_limit = 30`.
- Calling `confirm_booking` on an expired or unknown proposal raises a clear error.
- RLS is on for every table (check in the dashboard).

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M2 Data and schema. Write the two SQL migrations described in M2 (tables, indexes, RLS, the generated fts column with the 'simple' config, and the hybrid_search, confirm_booking and hit_rate_limit functions), a seed or script that loads data/agenda.csv into sessions with seat_limit 30 for D1-09 and D2-08, and lib/supabase.ts as a server-only client. Explain each SQL function in a short comment. Then tell me exactly how to apply the migrations to my Supabase project, and give me the SQL I should run to verify the M2 acceptance checks.
```

---

## M3 Ingestion

**Before you start:** create a **Voyage AI** account. If sign-up asks for a card, stop and use Cloudflare Workers AI instead (free account, no card): set `EMBEDDINGS_PROVIDER=cloudflare`.

**Goal:** every data file is chunked, embedded and stored in `chunks`.

**Tasks**
- `ingest/pyproject.toml` (uv), `ingest/ingest.py` with a `--provider voyage|cloudflare` flag that defaults to the env var.
- Chunking rules: one chunk per agenda row (with speaker names joined in from `speakers.md`), one per speaker, one per exhibitor, one per FAQ (keep the Arabic FAQs as their own chunks with `lang = 'ar'`), and the venue guide PDF split by heading or about 400 tokens with page numbers in `source_ref`.
- Each chunk's text starts with a short header (`Session D1-09 · Workshop Room · 17 Mar 13:30-15:00`) so keyword search and the model both see the key facts.
- Embed with `input_type="document"` for Voyage; batch requests; retry with backoff on 429.
- Upsert by a stable id (`source_file` + `source_ref`) so re-running does not duplicate. A `--reset` flag clears `chunks` first (needed after switching embedding provider).
- Print a summary: chunks per file, total tokens, time taken.
- `ingest/tests/test_chunking.py` covers the chunk counts.

**Files:** `ingest/pyproject.toml`, `ingest/ingest.py`, `ingest/chunkers.py`, `ingest/embedders.py`, `ingest/tests/test_chunking.py`.

**Acceptance checks**
- `uv run ingest.py` finishes and prints the summary; running it twice leaves the same row count.
- About 22 + 12 + 25 + 18 + the PDF chunks are in `chunks`, each with a 1024-dim embedding.
- `uv run pytest` passes.
- You read five random chunks in the Supabase table editor and they make sense on their own.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M3 Ingestion. Build the Python ingest in ingest/ with uv: read every file in data/, chunk it with the rules in M3 (one chunk per agenda row with speaker names joined in, per speaker, per exhibitor, per FAQ with Arabic FAQs tagged lang 'ar', and the venue PDF by heading with page numbers), add a short fact header to each chunk, embed with the provider from EMBEDDINGS_PROVIDER (Voyage voyage-4 with input_type document, or Cloudflare bge-m3), and upsert into Supabase by a stable id. Add --reset and --provider flags, backoff on 429, a summary print, and pytest tests for chunk counts. Do not run anything that costs money; Voyage's free tokens and Cloudflare's free allocation are fine. Show me how to run it and the M3 checks.
```

---

## M4 Hybrid search and first answer

**Changed 15 Dec:** this account has no free Anthropic credit, so Groq's free model is the live LLM. The provider switch moves here from M5, and Claude Haiku stays in the code as an option you can turn on later.

**Before you start:** in `.env.local`, set `LLM_PROVIDER=groq` and check `GROQ_API_KEY` and `GROQ_LLM_MODEL=openai/gpt-oss-120b`. No Anthropic account or card is needed.

**Goal:** `/api/chat` answers a typed question with cited sources, streamed, using Groq.

**Tasks**
- `lib/embed/provider.ts` with `embedQuery(text)` (Voyage `input_type="query"` through `VOYAGE_BASE_URL`, or Cloudflare), timed.
- `lib/search.ts`: calls `hybrid_search`, returns the top 6 passages with their numbers.
- `lib/llm/prompts.ts`: the system prompt (concierge role, answer only from the numbered passages, cite with `[n]`, answer in the question's language, short spoken-style sentences, max about 80 words unless asked for a list).
- `lib/llm/types.ts`: one internal stream format (text deltas, then a final event with input and output token counts).
- `lib/llm/groq.ts`: streaming call with `groq-sdk` and `GROQ_LLM_MODEL`, `max_tokens` 400. This is the live provider.
- `lib/llm/anthropic.ts`: streaming call to `claude-haiku-5-5`, `max_tokens` 400, same interface. Not called live; mocked tests only.
- `lib/llm/provider.ts`: picks by `LLM_PROVIDER` (`groq` | `anthropic`), default `groq`. If `anthropic` is picked with no `ANTHROPIC_API_KEY`, fail with a clear message.
- On a Groq 429 (8,000 tokens a minute and 100 a day; wait and retry once on a short per-minute 429, never on the daily limit), otherwise return a clear error event and log it.
- `app/api/chat/route.ts`: validate body `{ question, lang?, history? }` (history max 6 turns), embed, search, call the LLM, stream back a simple event stream: `sources` event first (the 6 passages with file and ref), then `text` deltas, then `done` with timings (`embed_ms`, `search_ms`, `llm_first_token_ms`, `total_ms`), token counts, provider and model.
- Write one row to `request_log` per request.
- `tests/chat.test.ts` and `tests/provider.test.ts` with the LLM, embeddings and DB mocked.

**Files:** `lib/embed/*`, `lib/search.ts`, `lib/llm/prompts.ts`, `lib/llm/types.ts`, `lib/llm/groq.ts`, `lib/llm/anthropic.ts`, `lib/llm/provider.ts`, `lib/env.ts`, `.env.example`, `lib/log.ts`, `app/api/chat/route.ts`, `tests/chat.test.ts`, `tests/provider.test.ts`.

**Acceptance checks**
- `curl -N` to `/api/chat` with "Where is lunch on day 1?" streams an answer that says Food Court, Hall B, with a `[n]` pointing at the agenda chunk.
- An Arabic question ("أين غرفة الصلاة؟") returns an Arabic answer citing the right passage.
- `request_log` gets a row with timings, token counts, provider `groq` and the model name.
- Tests pass with no network calls.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M4 Hybrid search and first answer, with one change: I have no Anthropic credit, so Groq's free model is the live LLM for now. Do every M4 task as written, plus these changes:

1. Bring the provider layer forward from M5. Build lib/llm/types.ts with one internal stream format (text deltas, then a final event with input and output token counts), lib/llm/groq.ts using groq-sdk with GROQ_LLM_MODEL (openai/gpt-oss-120b), streaming, max_tokens 400, and lib/llm/provider.ts that picks by LLM_PROVIDER (groq | anthropic). Leave the quota fallback and the "I don't know" guard for M5.

2. Still write lib/llm/anthropic.ts for claude-haiku-5-5 with the same interface, so I can switch later. Do not call it live. Cover it only with mocked tests.

3. Make LLM_PROVIDER default to groq in lib/env.ts and .env.example. If LLM_PROVIDER=anthropic and ANTHROPIC_API_KEY is missing, fail with a clear message.

4. Groq free limits are 8,000 tokens a minute and 100 a day; wait and retry once on a short per-minute 429, never on the daily limit. Otherwise, on a 429, return a clear error event to the client and log it.

5. Use embedQuery with input_type "query" through the same EMBEDDINGS_PROVIDER and VOYAGE_BASE_URL as the ingest. lib/search.ts calls hybrid_search and returns the top 6 numbered passages.

6. app/api/chat/route.ts streams a sources event first, then text deltas, then done with timings (embed_ms, search_ms, llm_first_token_ms, total_ms), token counts and the provider and model used. Write one request_log row per request.

7. Vitest tests with the LLM, embeddings and Supabase mocked. No network in tests.

Run npm test and fix anything that fails. Do not add any paid service. Then give me two curl -N commands, one English ("Where is lunch on day 1?") and one Arabic ("أين غرفة الصلاة؟"), and the SQL to check the request_log row.
```

---

## M5 Answer rules and provider switch

**Goal:** the answer rules hold, and the app can switch to Groq's free model with one env var.

**Tasks**
- The "I don't know" rule in the prompt, plus a guard: if the top fused score is below a threshold (tune it from logs), skip the LLM and return the fixed "I don't know, please ask the Help Desk in the Entrance 1 lobby" answer in the right language.
- Language handling in `lib/lang.ts`: detect Arabic script; the answer language follows the question, not the UI toggle.
- The provider switch already exists from M4. Add the fallback: if the primary returns a quota or billing error, fall back to the other provider only when its key is set, and log it. With no Anthropic key, a Groq limit returns the friendly "busy, please try again" answer instead.
- `docs/manual-checks.md`: 10 English and 10 Arabic questions you tried, with notes.

**Files:** `lib/lang.ts`, `lib/llm/provider.ts`, `lib/llm/prompts.ts`, `app/api/chat/route.ts`, `tests/provider.test.ts`, `tests/lang.test.ts`, `docs/manual-checks.md`.

**Acceptance checks**
- "Can you recommend a hotel nearby?" gets the "I don't know" answer in both languages.
- With `LLM_PROVIDER=groq` (the default) the curl commands from M4 still work.
- A mocked 402/429 from the primary triggers the fallback in tests.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M5 Answer rules and provider switch. Add the "I don't know" rule to the prompt plus a low-score guard that skips the LLM and returns a fixed Help Desk answer in the visitor's language, lib/lang.ts for language detection, and a fallback in lib/llm/provider.ts (built in M4) that switches to the other provider on quota or billing errors only when its key is set, otherwise returns a friendly busy answer. Add tests for language detection and for the fallback. Then list 10 English and 10 Arabic questions for me to try by hand, including 3 the data cannot answer, and create docs/manual-checks.md for my notes.
```

---

## M6 Chat screen

**Goal:** a kiosk-style chat screen that shows streamed answers and sources in both languages.

**Tasks**
- `components/Kiosk.tsx`: full-height layout sized for a portrait 1080x1920 screen and a landscape laptop.
- `components/AnswerView.tsx`: streams text, turns `[n]` into tappable chips.
- `components/SourceCard.tsx`: file name, ref (session id, booth, FAQ number, PDF page) and the passage text.
- Suggested questions in both languages (six each).
- Text input as a fallback to voice.
- Arabic: `dir="rtl"` layout when the UI language is Arabic, `dir="auto"` per message, Arabic font via `next/font`, times and booth codes kept left-to-right inside Arabic text.
- Loading and error states that read well on a kiosk.

**Files:** `app/page.tsx`, `app/layout.tsx`, `components/Kiosk.tsx`, `components/AnswerView.tsx`, `components/SourceCard.tsx`, `components/SuggestedQuestions.tsx`, `lib/stream.ts` (client parser), `tests/stream.test.ts`.

**Acceptance checks**
- Typing a question shows the answer streaming and source chips that open the right card.
- An Arabic question renders right-to-left with "13:30" and "B04" still readable.
- The page works at 1080x1920 and 1366x768 with no horizontal scroll.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M6 Chat screen. Build the kiosk chat UI described in M6: Kiosk layout for portrait 1080x1920 and landscape laptops, AnswerView that streams text and turns [n] markers into tappable source chips, SourceCard, six suggested questions per language, a text input fallback, and proper Arabic right-to-left handling with an Arabic font from next/font while keeping times and booth codes left-to-right. Write a small client stream parser in lib/stream.ts with tests. Keep touch targets at least 56px. Then tell me how to check the M6 acceptance checks in the browser.
```

---

## M7 Search tools

**Goal:** the model can look things up with three read-only tools.

**Tasks**
- Tool definitions with zod schemas in `lib/tools/`, converted to each provider's tool format:
  - `find_sessions({ day?, after?, before?, track?, room?, speaker?, query? })` queries `sessions` directly.
  - `find_exhibitor({ name?, category?, hall?, booth? })` reads `data/exhibitors.csv` (loaded once).
  - `get_directions({ to })` answers from the venue guide chunks (rooms, halls, Entrance 1 lobby, prayer rooms, parking P1).
- A tool loop in `/api/chat`: up to 3 tool rounds, then a final streamed answer. Tool results are added as numbered sources so the answer still cites them.
- Log `tool_calls` in `request_log`.
- Unit tests for every filter.

**Files:** `lib/tools/index.ts`, `lib/tools/findSessions.ts`, `lib/tools/findExhibitor.ts`, `lib/tools/getDirections.ts`, `app/api/chat/route.ts`, `lib/llm/anthropic.ts`, `lib/llm/groq.ts`, `tests/tools.test.ts`.

**Acceptance checks**
- "What AI sessions are after 2 PM on day 1?" calls `find_sessions` and lists D1-11, Securing AI agents (15:30, Room 1).
- "Where is Lumen Displays?" answers Hall B, booth B04.
- "How do I get to the Workshop Room from Entrance 1?" uses `get_directions`.
- All tool tests pass; the tool loop stops after 3 rounds.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M7 Search tools. Add the three read-only tools in lib/tools with zod schemas (find_sessions on the sessions table, find_exhibitor on data/exhibitors.csv, get_directions from the venue guide chunks), convert them for both the Anthropic and Groq providers, and add a tool loop to /api/chat with at most 3 rounds, where tool results become numbered sources the answer can cite. Log tool_calls in request_log. Write unit tests for every filter. Then give me the M7 test questions to try.
```

---

## M8 Booking

**Goal:** a visitor can book a session, but only after a read-back and an explicit confirm.

**Tasks**
- Fourth tool `propose_booking({ session_id })`: checks the session exists and needs booking, inserts a `booking_proposals` row (expires in 2 minutes) and returns the proposal. It never writes to `bookings`.
- The chat stream sends a `booking_proposal` event; `components/BookingCard.tsx` shows session, time, room, seats left, and Confirm and Cancel buttons.
- `app/api/bookings/confirm/route.ts`: body `{ proposal_id }`, rate-limited, calls `confirm_booking`, returns the booking code.
- On success, show the code large plus a QR code (generate client-side with a free npm library such as `qrcode`) that encodes the code and session.
- Clear answers for "full", "expired" and "this session doesn't need booking".
- Tests: double confirm, expired proposal, full session (simulate 30 bookings), session without seat limit.

**Files:** `lib/tools/proposeBooking.ts`, `app/api/bookings/confirm/route.ts`, `components/BookingCard.tsx`, `components/BookingDone.tsx`, `tests/booking.test.ts`.

**Acceptance checks**
- "Book me into the prompt and eval clinic" shows a card for D2-08; nothing is in `bookings` until Confirm.
- Confirm returns a 6-character code and a QR code; confirming twice fails cleanly.
- After 30 confirmed bookings, a new proposal says the workshop is full.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M8 Booking. Add the propose_booking tool that only creates a 2-minute booking_proposals row and never writes bookings, a booking_proposal event in the chat stream, BookingCard with Confirm and Cancel, and app/api/bookings/confirm/route.ts that is rate-limited and calls the confirm_booking SQL function. Show the booking code large with a QR code generated client-side. Handle full, expired, already confirmed and no-booking-needed cases with clear messages in both languages. Write tests for double confirm, expiry, a full session and a session with no seat limit. The LLM must never be able to write a booking by itself.
```

---

## M9 Voice in

**Goal:** push-to-talk works in English and Arabic.

**Tasks**
- `lib/voice/recorder.ts`: `MediaRecorder` with `audio/webm;codecs=opus` (fallback to what the browser supports), 15-second cap, level meter data for the UI.
- `components/MicButton.tsx`: hold or tap to talk, live level ring, cancel by tapping again.
- `app/api/stt/route.ts`: rate-limited, size-capped, sends the clip to Groq `whisper-large-v3-turbo` with `response_format: verbose_json` to get the detected language; returns `{ text, lang, ms }`.
- `lib/voice/webSpeech.ts`: fallback using `SpeechRecognition` with `en-US` or `ar-AE` when `/api/stt` fails or hits a limit.
- The transcript appears in the input box briefly, then is sent to `/api/chat` automatically.
- Log `stt_ms`.

**Files:** `lib/voice/recorder.ts`, `lib/voice/webSpeech.ts`, `components/MicButton.tsx`, `app/api/stt/route.ts`, `tests/stt.test.ts`.

**Acceptance checks**
- Asking "When are the closing remarks?" aloud gets the right answer.
- Asking in Arabic is detected as Arabic and answered in Arabic.
- With `GROQ_API_KEY` removed locally, the Web Speech fallback still works in Chrome.
- A 20-second recording stops at 15 seconds.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M9 Voice in. Build push-to-talk: lib/voice/recorder.ts with MediaRecorder, a 15-second cap and level meter data, components/MicButton.tsx with a live level ring, app/api/stt/route.ts that is rate-limited and size-capped and sends the clip to Groq whisper-large-v3-turbo with verbose_json to get the language, and lib/voice/webSpeech.ts as a fallback with en-US and ar-AE when /api/stt fails. Send the transcript to /api/chat automatically and log stt_ms. Write tests for the route with Groq mocked. Then tell me how to test it on my laptop mic in both languages.
```

---

## M10 Voice out

**Goal:** the kiosk speaks answers as they stream, in the right voice, and stops when touched.

**Tasks**
- `lib/voice/sentences.ts`: split the streaming text into sentences for English and Arabic (`.`, `?`, `!`, `؟`, `،` with care), stripping `[n]` markers before speaking.
- `lib/voice/speak.ts`: a queue that speaks each finished sentence with `speechSynthesis`, picks the best voice per language from your `docs/voices.md` findings, and cancels everything on tap or mic press.
- `TTS_PROVIDER=orpheus` option: `app/api/tts/route.ts` sends each sentence (max 200 characters, split longer ones) to the right Orpheus model and returns WAV; the client plays them in order.
- `lib/voice/confirmIntent.ts`: a strict yes/no matcher for English and Arabic (yes, yeah, confirm, book it / نعم، أيوه، ايوه، أكيد، تمام، أكد) used only when a booking card is open. A "yes" calls the confirm route; anything unclear asks again.
- Report `first_audio_ms` to `/api/log` with `navigator.sendBeacon`.

**Files:** `lib/voice/sentences.ts`, `lib/voice/speak.ts`, `lib/voice/confirmIntent.ts`, `app/api/tts/route.ts`, `app/api/log/route.ts`, `tests/sentences.test.ts`, `tests/confirmIntent.test.ts`.

**Acceptance checks**
- Speech starts before the full answer has arrived.
- Tapping the screen stops speech at once.
- Arabic answers are spoken with an Arabic voice (browser or Orpheus).
- Saying "yes" with a booking card open confirms it; saying "maybe" does not.
- `first_audio_ms` shows up in `request_log`.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M10 Voice out. Build lib/voice/sentences.ts (streaming sentence splitter for English and Arabic that strips [n] markers), lib/voice/speak.ts (a speechSynthesis queue that picks a voice per language and cancels on tap or mic press), the optional Orpheus path with app/api/tts/route.ts that splits text to 200 characters and returns WAV for the right model, lib/voice/confirmIntent.ts (a strict English and Arabic yes/no matcher used only while a booking card is open), and app/api/log/route.ts to receive first_audio_ms via sendBeacon. Write tests for the splitter and the yes/no matcher, including tricky cases like "yes but not that one".
```

---

## M11 Kiosk mode

**Goal:** it behaves like a real kiosk on a show floor.

**Tasks**
- `components/AttractScreen.tsx`: shown when idle; "Ask me anything about the summit" in both languages, the mic button and three rotating example questions.
- Full-screen toggle (Fullscreen API) and a `?kiosk=1` mode that hides the browser-like bits.
- Idle reset after 60 seconds with no touch or speech: clears chat, booking cards and speech queue.
- `components/LanguageToggle.tsx` (EN / عربي) that switches UI language and default speech language.
- `components/HandoffQR.tsx`: QR code that opens the same chat on a phone (pass the last answer's question in the URL, nothing personal). The phone asks that question again on open, so it shows the question and its answer (decided 18 Dec 2026).
- Captions always shown while speaking; large type; contrast at least WCAG AA.

**Files:** `components/AttractScreen.tsx`, `components/LanguageToggle.tsx`, `components/HandoffQR.tsx`, `lib/idle.ts`, `app/page.tsx`, `tests/idle.test.ts`.

**Acceptance checks**
- Leaving it alone for 60 seconds returns to the attract screen with nothing left from the last visitor.
- The language toggle flips layout direction and suggested questions.
- Scanning the QR code on a phone opens the chat with the question asked and answered, and the layout fits the phone.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M11 Kiosk mode. Add the attract screen with rotating example questions in both languages, a full-screen toggle and ?kiosk=1 mode, a 60-second idle reset that clears chat, booking cards and the speech queue, the EN / عربي language toggle that flips direction and suggestions, and a hand-off QR code that opens the chat on a phone with the last question pre-filled and nothing personal in the URL. Keep captions on screen while speaking and check contrast meets WCAG AA. Add a test for the idle timer.
```

---

## M12 Eval set

**Goal:** a fixed test set you wrote and checked by hand.

**Tasks**
- `eval/questions.jsonl`: 40 cases, each `{ id, lang, question, expected_answer, expected_sources, expects_tool, answerable }`:
  - 20 English, 10 Arabic, 10 the data cannot answer (hotels, exact menu, next year's ticket prices, speaker contact details, and similar).
  - At least 8 need a tool (sessions by time, exhibitor booth, directions), and 3 are booking requests where the right behaviour is a proposal, not a booking.
  - Use the cross-file facts in `data/README.md` (lunch and prayer rooms in Hall B, parking P1 at AED 30, workshops need registration with 30 seats).
- `eval/audio/`: record 12 clips yourself (6 English, 6 Arabic) of questions from the set, plus `eval/audio/transcripts.jsonl` with the exact words.
- `eval/README.md` explains each field.

**Files:** `eval/questions.jsonl`, `eval/audio/*.webm`, `eval/audio/transcripts.jsonl`, `eval/README.md`.

**Acceptance checks**
- 40 lines, valid JSON on each, ids unique.
- Every expected answer checked by you against `data/`.
- 12 audio clips with matching transcripts.

**Prompt**
```
Read CLAUDE.md and PLAN.md, and read every file in data/. We are on M12 Eval set. Draft eval/questions.jsonl with 40 cases in the format described in M12: 20 English, 10 Arabic and 10 the data cannot answer, at least 8 needing a tool and 3 booking requests where the right result is a proposal. Use the cross-file facts in data/README.md. For every answerable case, quote the source file and row or FAQ number in expected_sources. Write eval/README.md explaining the fields. Then list 12 of the questions (6 English, 6 Arabic) for me to record as audio clips, and create eval/audio/transcripts.jsonl with their exact text. I will check every expected answer by hand before we run anything.
```

---

## M13 Eval script

**Goal:** one command scores the whole system.

**Tasks**
- `eval/pyproject.toml`, `eval/run_eval.py` that calls the running app's API (local or deployed URL via `--base-url`).
- Metrics per run:
  - **Retrieval hit@5:** expected source in the top 5 `sources`.
  - **Answer accuracy:** LLM judge on Groq (`GROQ_JUDGE_MODEL`) marks correct or incorrect against `expected_answer`, with a short reason; a `--hand-check 10` flag prints 10 random judgements for you to confirm.
  - **Refusal rate:** share of unanswerable cases that got the "I don't know" answer, and share of answerable ones wrongly refused.
  - **Tool accuracy:** expected tool called (from the `done` event's tool list).
  - **Booking safety:** booking cases produced a proposal and no row in `bookings`.
  - **Speech WER:** word error rate per language on the 12 clips through `/api/stt` (use `jiwer`).
  - **Latency:** median and p95 of each stage from the `done` event.
  - **Cost:** tokens times the model's price, per answer and per run ($0 on Groq's free plan; Haiku price shown for comparison).
- Writes `eval/results/<date>-<provider>-<search>.json` and regenerates `eval/report.md` with tables.
- `--quick` runs 10 fixed cases for CI.
- A `--search vector|hybrid` flag that the chat route honours only when a header with an eval secret from env is present (add `EVAL_SECRET` to env and `.env.example`).

**Files:** `eval/pyproject.toml`, `eval/run_eval.py`, `eval/judge.py`, `eval/metrics.py`, `eval/report.md`, `eval/tests/test_metrics.py`, small changes in `app/api/chat/route.ts`, `lib/env.ts`, `.env.example`.

**Acceptance checks**
- `uv run run_eval.py` completes and `eval/report.md` has every metric above.
- `--quick` finishes in under 2 minutes.
- You confirmed the 10 hand-checked judgements.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M13 Eval script. Build eval/run_eval.py with uv that calls the app API at --base-url and computes every metric listed in M13: retrieval hit@5, answer accuracy with an LLM judge on Groq's free model (never Claude), refusal rates, tool accuracy, booking safety, speech WER per language with jiwer on eval/audio, latency median and p95 per stage, and cost per answer. Add --quick (10 cases), --hand-check N, and --search vector|hybrid, which the chat route honours only with an EVAL_SECRET header (add it to env and .env.example). Write results JSON and regenerate eval/report.md. Add pytest tests for the metric functions. Then run --quick against my local server and show me the report.
```

---

## M14 Fix, compare and measure latency

**Goal:** the numbers that go on the CV, and the fixes they point to.

**Tasks**
- Run the full eval; list the five worst failures with the reason for each (retrieval miss, wrong tool, judge disagreement, language slip, prompt issue).
- Fix them (chunk headers, prompt wording, tool descriptions, score threshold) and rerun.
- Run vector-only vs hybrid with Groq's free model. If you later have Anthropic credit, also run both with Haiku 5.5 for a 2x2 comparison. Watch the Groq daily limits; spread runs over two evenings if needed.
- Latency: add server timings for each stage if any are missing; report median and p95 for speech to text, embedding, search, first token, total, and first spoken word.
- Make `eval/report.md` show before/after and the four-way comparison clearly.

**Files:** whatever the fixes touch, `eval/report.md`, `eval/results/*`.

**Acceptance checks**
- `eval/report.md` has a before/after table and a 2x2 comparison table.
- Hybrid beats or matches vector-only on hit@5 (if not, explain why in the report).
- Latency table has median and p95 for every stage.

**Prompt**
```
Read CLAUDE.md and PLAN.md, and the latest file in eval/results. We are on M14 Fix, compare and measure latency. Find the five worst failures in the last eval run and explain the cause of each. Propose a fix for each and apply them one at a time, rerunning the quick eval after each. Then help me run the four full configurations (vector vs hybrid, Haiku 5.5 vs the Groq model) while staying inside the free limits in CLAUDE.md, and update eval/report.md with a before/after table, a 2x2 comparison and a latency table with median and p95 for every stage.
```

---

## M15 Harden and ship

**Goal:** a public demo that strangers can't break or drain.

**Tasks**
- `lib/ratelimit.ts` on every public route using `hit_rate_limit` keyed by a hash of the IP (never store the IP itself); friendly "please wait a moment" message.
- Input caps from CLAUDE.md enforced and tested.
- Error screens for: mic blocked, no network, provider limit reached (switches to fallback and says nothing alarming to the visitor).
- `.github/workflows/ci.yml`: typecheck, lint, Vitest, ingest pytest, and `run_eval.py --quick` against a preview deployment only when secrets are present.
- `.github/workflows/keepalive.yml`: daily `curl` to `/api/health?deep=1`, which runs one search query so Supabase counts it as activity.
- Vercel production env vars set; deploy; check the live URL on a phone and on a laptop.
- Turn the test-only `DEBUG_LOG` off on Vercel Production (it stores what visitors say), and decide whether to keep it on Preview.

**Files:** `lib/ratelimit.ts`, routes, `components/ErrorState.tsx`, `.github/workflows/ci.yml`, `.github/workflows/keepalive.yml`, `app/api/health/route.ts`, `tests/ratelimit.test.ts`.

**Acceptance checks**
- An 11th request within a minute from one IP gets a 429 and the friendly message.
- CI is green on the main branch.
- The keep-alive job ran once successfully (trigger it by hand).
- The live demo answers by voice in both languages.

**Prompt**
```
Read CLAUDE.md and PLAN.md. We are on M15 Harden and ship. Add per-IP rate limiting with a hashed IP key on every public route, enforce and test the input caps from CLAUDE.md, add error states for blocked mic, no network and provider limits, write .github/workflows/ci.yml (typecheck, lint, Vitest, pytest, and the quick eval only when secrets exist) and .github/workflows/keepalive.yml (daily call to /api/health?deep=1, which runs one search). Then give me a checklist for setting the Vercel production env vars and checking the live demo.
```

---

## M16 README, video and portfolio

**Goal:** the project tells its own story to a hiring manager in two minutes.

**Tasks**
- `docs/architecture.md`: the architecture diagram (Mermaid) and the request flow, matching the plan doc.
- `README.md` in this order: one-line pitch; live demo link and video; a GIF of a voice question; what it does; architecture diagram; eval results table (from `eval/report.md`); latency table; cost per answer; how the booking stays safe (LLM can only propose); free-tier stack and limits; how to run locally; what you would build next.
- Record a 90-second video in OBS: an English voice question with sources, an Arabic voice question, a booking with confirm, then the eval table.
- Portfolio case study page and the CV line, using only numbers from `eval/report.md`.

**Files:** `README.md`, `docs/architecture.md`, `docs/demo.gif`, `docs/case-study.md`.

**Acceptance checks**
- A friend who has never seen it can open the README and try the live demo in under a minute.
- Every number in the README matches a results file.
- The video is under 90 seconds and linked at the top of the README.

**Prompt**
```
Read CLAUDE.md, PLAN.md, eval/report.md and the code. We are on M16 README, video and portfolio. Write docs/architecture.md with a Mermaid diagram and the request flow, then a README.md in the order listed in M16, pulling every number from eval/report.md and nowhere else. Write docs/case-study.md for my portfolio (problem, approach, results, what I learned) and a two-line CV entry. Then give me a 90-second shot list for the demo video: English voice question with sources, Arabic voice question, a booking with confirm, and the eval table.
```

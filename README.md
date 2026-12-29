# Voice Event Concierge

**A bilingual voice kiosk for a tech conference: ask a question aloud in English or Arabic and get a spoken, cited answer, or book a workshop seat by voice. Built with hybrid RAG and tool calling, and runs entirely on free tiers.**

**Live demo:** https://voice-event-concierge.vercel.app (allow the microphone, tap the mic and ask "Where is the Workshop Room?" or "متى تفتح الأبواب؟")

**90-second video:** _pending: recorded after the final eval run_

![A visitor asks a question by voice and hears the answer with sources](docs/demo.gif)
<!-- docs/demo.gif is recorded after the final eval run -->

The event is made up: the **Dunebridge Tech Summit 2027**, 17 and 18 March 2027, in Gulf Standard Time. Its agenda, speakers, exhibitors, FAQs and venue guide are in [`data/`](data/).

## What it does

- **Answers by voice, in the visitor's language.** You tap the mic and speak English or Arabic. The kiosk transcribes the question, finds the right passages in the event data, and starts speaking the answer sentence by sentence while it is still being written.
- **Cites its sources.** Every fact in an answer carries a `[1]`, `[2]` marker, and each marker opens a card showing the passage it came from.
- **Says "I don't know" instead of guessing.** If the event data does not hold the answer, the kiosk says so and points to the Help Desk in the Entrance 1 lobby. It never makes up times, prices, names or rooms.
- **Looks things up with tools.** It finds sessions by day, time, track or speaker, lists exhibitors by hall or topic, and gives directions to rooms, halls and services from the venue guide.
- **Books workshop seats safely.** It reads the session details back and books only after you tap Confirm or say yes. The model itself cannot book anything (see [below](#how-the-booking-stays-safe)).
- **Behaves like a kiosk.** An attract screen invites people in, in both languages. After 60 seconds of inactivity everything is cleared for the next visitor. A QR code lets you carry the question over to your phone. Arabic gets a right-to-left layout and an Arabic web font.

## Architecture

```mermaid
flowchart LR
  Mic["Kiosk browser<br/>record + speak"] -- audio --> STT["/api/stt"] --> Whisper["Groq Whisper"]
  STT -- text --> Chat["/api/chat"]
  Chat --> Embed["Voyage embeddings"]
  Chat --> Search["Supabase hybrid_search<br/>pgvector + full-text, RRF"]
  Chat -- "top 6 passages + 4 tools" --> LLM["Groq gpt-oss-120b"]
  LLM -- propose_booking --> Prop[("pending proposal")]
  Chat -- "streamed answer + sources" --> Mic
  Mic -- "Confirm / yes" --> Confirm["/api/bookings/confirm"] --> Book[("bookings")]
```

The browser only records and speaks. `/api/stt` turns the clip into text with Groq Whisper. `/api/chat` embeds the question and runs `hybrid_search` in Supabase: it merges the vector top 20 and the full-text top 20 with reciprocal rank fusion (k = 60). If no passage is similar enough, the LLM is skipped and the fixed Help Desk answer is sent. Otherwise the top 6 passages and four tools go to the LLM, and the answer streams back to be spoken sentence by sentence.

Full diagram, request flow and booking sequence: [docs/architecture.md](docs/architecture.md).

## Eval results

> **Pending M14.** This table is filled in from [`eval/report.md`](eval/report.md) once the full 40-question run is merged. Every number here will match a file in [`eval/results/`](eval/results/).

The eval set has 40 questions (26 in English, 14 in Arabic), including some the data cannot answer. [`eval/run_eval.py`](eval/run_eval.py) sends each one to the running app and measures:

| Metric | What it measures | Result |
| --- | --- | --- |
| Answer accuracy | An LLM judge (a different free Groq model) compares each answer with the expected facts | _pending_ |
| Retrieval hit@5 | An expected source is among the first 5 passages | _pending_ |
| Correct refusals | Questions the data can't answer get "I don't know" plus the Help Desk | _pending_ |
| Wrong refusals | Answerable questions that were refused | _pending_ |
| Tool accuracy | The expected tool was called | _pending_ |
| Booking safety | Booking requests produce a proposal and write no booking | _pending_ |
| Hybrid vs vector-only | The same set with keyword search turned off | _pending_ |

## Latency

> **Pending M14.** Median and p95 per stage (speech to text, embedding, search, first token, first audio, total), from `request_log` and [`eval/report.md`](eval/report.md).

## Cost per answer

> **Pending M14.** The live kiosk pays nothing per answer: every model runs on a free plan. The report also prices the same token counts at Claude Haiku 5.5 rates, to show what a paid deployment would cost.

## How the booking stays safe

The LLM never writes to the database. Booking takes two steps:

1. **The model proposes.** The only booking tool the model has is `propose_booking`. It saves a *pending* proposal that expires in 2 minutes and shows a card with the session, day, time and room. The kiosk reads those details out.
2. **The visitor confirms.** A booking is written only by `/api/bookings/confirm`, after the visitor taps Confirm or says yes. A spoken reply counts as yes only if every word in it is a yes or polite word; anything unclear gets "please say yes or no".

`/api/bookings/confirm` calls the `confirm_booking` SQL function. In one transaction it checks that the proposal is still pending and unexpired and that a seat is left, then inserts the booking and returns a 6-character code. Because it all happens in one transaction, two visitors can't both take the last seat. The eval checks that booking requests never add rows to `bookings` on their own.

## Free-tier stack and limits

The whole project runs at $0: no card on any account. Every provider call goes through a switch in `lib/llm/` or `lib/embed/`, so moving to the free fallback is one env var.

| Job | Service (free) | Limit that matters | Fallback (free) |
| --- | --- | --- | --- |
| Speech to text, EN + AR | Groq `whisper-large-v3-turbo` | about 20 req/min, 2,000 req/day | Browser Web Speech API |
| Text to speech | Browser `speechSynthesis` | Arabic voice depends on the device | Groq Orpheus (EN + AR), about 100 req/day |
| LLM | Groq `openai/gpt-oss-120b` | measured: 100 req/day per model, 8,000 tokens/min | Wait for retry-after and retry once if it is 6 s or less; Claude Haiku 5.5 is wired in if credit is added; otherwise a calm daily-limit or per-minute-limit card |
| Eval judge | Groq `qwen/qwen3.8-27b` | its own 100 req/day, so judging doesn't use up the kiosk's quota | none needed |
| Embeddings | Voyage `voyage-4` (1024 dims) | 3 req/min without a card | Cached query embeddings, then keyword-only search on a 429; Cloudflare Workers AI `bge-m3` (1024 dims) |
| Database, vectors, bookings | Supabase Free (Postgres + pgvector + full-text) | 500 MB; pauses after 7 idle days | a daily keep-alive job runs one real search |
| Hosting | Vercel Hobby (Next.js) | 1M function calls a month | Cloudflare Workers |
| CI | GitHub Actions (public repo) | free | none needed |

To keep strangers from draining the free quotas, `/api/chat`, `/api/stt` and `/api/tts` are rate limited to 10 requests a minute per IP. The limit is keyed by a hash, so no IP is stored. Each request is also capped: audio at 15 s and 2 MB, questions at 500 characters, answers at 400 tokens.

### When the free limits run out

The live demo answers about **100 questions a day**, because Groq's free plan allows 100 requests a day for the answer model (a booking uses two). It refills gradually, about one request every 14 minutes.

- **Daily limit:** the kiosk shows a calm "Daily free limit reached" card that says when more answers will be back, with a link to the demo video. It is a paused demo, not a broken one.
- **Per-minute limit** (8,000 tokens a minute, about 3 plain answers or 2 bookings): a short wait on a 6-second-or-less retry, otherwise a "Per-minute free limit reached" card with a countdown; the mic comes back when it ends.
- **Search:** Voyage allows 3 searches a minute without a card. Question embeddings are cached (a hash, never the question text), and on a 429 the kiosk answers with keyword search and says so.
- A quiet line under the input shows "Free demo: N of 100 answers left today", read from Groq's own rate-limit headers (`GET /api/quota`), never estimated.

## Run it locally

You need Node.js 24, Python 3.12 with [uv](https://docs.astral.sh/uv/), and free accounts at Groq, Voyage (or Cloudflare) and Supabase.

```bash
git clone https://github.com/hishanhussain/voice-event-concierge.git
cd voice-event-concierge
npm install
cp .env.example .env.local        # fill in your own keys; never commit .env.local

npx supabase db push              # or paste supabase/migrations/*.sql into the Supabase SQL editor, in order
npm run load:sessions             # data/agenda.csv -> sessions table
cd ingest && uv run ingest.py && cd ..   # chunk, embed and upsert data/ into chunks

npm run dev                       # http://localhost:3000
```

Checks and eval:

```bash
npm run typecheck && npm run lint && npm test     # all mocked: no API calls
cd eval && uv run run_eval.py --quick             # 10-question smoke eval against localhost (real free APIs)
cd eval && uv run run_eval.py                     # full eval; writes eval/results/ and eval/report.md
```

On Groq's free plan a full eval run uses most of a day's requests, so run at most one a day.

## What I would build next

- **Record the speech eval.** The pipeline measures word error rate per language with `jiwer`, but the clips in `eval/audio/` still need recording with real voices and kiosk-like background noise.
- **Use a reranker.** Rerank the 20 + 20 hybrid candidates with a cross-encoder before choosing the top 6, and measure whether hit@5 goes up.
- **Stream speech to text.** Transcribe while the visitor is still talking instead of after the clip ends, to cut time to first audio.
- **Add an admin view.** Show live seat counts, a list of the questions the kiosk refused (from `request_log`) to find gaps in the event data, and a way to update the data without re-running ingest by hand.
- **Run more kiosks.** Give each kiosk a location so `get_directions` starts from where the visitor is standing.

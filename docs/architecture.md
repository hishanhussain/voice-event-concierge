# Architecture

The kiosk answers spoken questions about the Dunebridge Tech Summit 2027 in English or Arabic, with numbered sources, and can book a workshop seat by voice. Everything runs on free tiers.

The browser only records and speaks. The server does the rest: speech to text, search, the LLM and its tools, and the one route that writes bookings. The LLM never writes to the database.

## Diagram

Colours: **blue** runs in the kiosk browser, **yellow** is a Vercel route (public routes are limited to 10 requests a minute per hashed IP), **green** is a free model API, **grey** is Supabase.

```mermaid
flowchart LR
  Mic["Kiosk: mic<br/>(Web Speech fallback)"]:::browser -- "audio ≤15 s" --> STT["/api/stt"]:::route
  STT --> Whisper["Groq Whisper"]:::provider
  STT -- text --> Chat["/api/chat"]:::route
  Chat --> Embed["Voyage embeddings<br/>(Cloudflare fallback)"]:::provider
  Chat --> Search["hybrid_search()<br/>vector + full-text, RRF"]:::db
  Chat -- "top 6 passages<br/>+ 4 tools" --> LLM["Groq gpt-oss-120b<br/>(Claude Haiku switchable)"]:::provider
  LLM -- propose_booking --> Proposals[("pending proposal<br/>expires in 2 min")]:::db
  Chat --> ReqLog[("request_log<br/>no audio, text or IP")]:::db
  Chat -- "streamed answer<br/>+ sources" --> Screen["Kiosk: answer, source cards,<br/>booking card, voice"]:::browser
  Screen -. "optional voice" .-> TTS["/api/tts"]:::route --> Orpheus["Groq Orpheus"]:::provider
  Screen -- "Confirm / yes" --> Confirm["/api/bookings/confirm"]:::route
  Confirm -- "confirm_booking():<br/>one transaction" --> Bookings[("bookings")]:::db

  classDef browser fill:#dbeafe,stroke:#1d4ed8,color:#0f172a
  classDef route fill:#fef9c3,stroke:#a16207,color:#0f172a
  classDef provider fill:#dcfce7,stroke:#15803d,color:#0f172a
  classDef db fill:#e7e5e4,stroke:#57534e,color:#0f172a
```

## Request flow

1. **Record.** The visitor taps the mic. The browser records up to 15 seconds (2 MB at most) and posts the clip to `/api/stt`.
2. **Speech to text.** `/api/stt` sends the clip to Groq Whisper and picks English or Arabic from Whisper's language scores. If Groq's speech limit is hit, the browser switches to its own Web Speech API (`en-US`, `ar-AE`).
3. **Embed and search.** `/api/chat` checks the per-IP rate limit and the 500-character cap, embeds the question with Voyage, and calls `hybrid_search` in Supabase. It takes the vector top 20 and the full-text top 20 (built with the `simple` config so Arabic is not stemmed wrongly) and merges them with reciprocal rank fusion, k = 60.
4. **Guard.** If no passage reaches a cosine similarity of 0.3 (`MIN_TOP_SIMILARITY`), the LLM is skipped and the fixed Help Desk answer goes back in the visitor's language. Nothing is guessed.
5. **Answer.** Otherwise the top 6 passages go to the LLM, numbered `[1]` to `[6]`, with four tools: `find_sessions`, `find_exhibitor`, `get_directions` and `propose_booking`. The model may call tools for up to 3 rounds (at most 4 calls a round), then must answer. Answers are capped at 400 output tokens and always come back in the language of the question.
6. **Stream and speak.** The answer streams back as server-sent events: `sources`, then `text` chunks, then `done`. The browser turns `[n]` markers into source cards, splits the stream into sentences, and speaks each one as soon as it is complete, with the browser's `speechSynthesis` or, optionally, Groq Orpheus through `/api/tts`.
7. **Log.** Each request writes one `request_log` row: timings per stage, tokens, provider, model, tool calls and answer kind. The browser sends time-to-first-audio to `/api/log`. No audio, transcript or IP is stored.

## Booking: the model can only propose

```mermaid
sequenceDiagram
  actor V as Visitor
  participant K as Kiosk
  participant C as /api/chat
  participant M as LLM
  participant DB as Supabase
  participant B as /api/bookings/confirm

  V->>K: "Book me a seat at the workshop"
  K->>C: question
  C->>M: passages + tools
  M->>C: propose_booking(session_id)
  C->>DB: insert booking_proposals (pending, expires in 2 min)
  C-->>K: booking_proposal event
  K->>V: reads the details back, shows Confirm
  V->>K: taps Confirm or says "yes"
  K->>B: proposal_id
  B->>DB: confirm_booking(proposal_id)
  Note over DB: one transaction: pending and unexpired?<br/>seats left? insert booking, mark confirmed
  DB-->>B: booking_code
  B-->>K: 6-character code
  K->>V: shows and speaks the code
```

- `propose_booking` only writes a pending proposal. It cannot create a booking.
- The only code that writes `bookings` is `/api/bookings/confirm`, and it runs only after the visitor hears the details and confirms.
- `confirm_booking` checks the proposal and the seat count and inserts the booking in one transaction, so two visitors cannot take the last seat.
- A proposal expires after 2 minutes. A spoken reply counts as yes only if every word is a yes or polite word (in English or Arabic). "No" cancels it, and anything unclear gets "please say yes or no" instead of a booking.

## Fallbacks and limits

| Part | Normal | If its free limit is hit |
| --- | --- | --- |
| Speech to text | Groq Whisper | Browser Web Speech API |
| LLM | Groq `openai/gpt-oss-120b` | Claude Haiku 5.5 if credit is ever added (`LLM_PROVIDER`); otherwise a calm "busy, please try again" answer |
| Embeddings | Voyage `voyage-4` | Cloudflare `@cf/baai/bge-m3` (same 1024 dimensions; re-run ingest after switching) |
| Voice | Browser `speechSynthesis` | Groq Orpheus (`TTS_PROVIDER=orpheus`) |

Every provider call goes through a switch in `lib/llm/` or `lib/embed/`, so moving to a fallback is one env var. Public routes are rate limited at 10 requests a minute per IP, keyed by an HMAC of the IP so the IP itself is never stored.

## Background jobs

- **CI** (`.github/workflows/ci.yml`): typecheck, lint, Vitest, and the ingest and eval pytest suites on every push. The quick eval runs only by hand, because it uses the same free daily limits as the kiosk.
- **Keep-alive** (`.github/workflows/keepalive.yml`): once a day it calls `/api/health?deep=1`, which runs one real search, so the Supabase Free project is not paused for inactivity.

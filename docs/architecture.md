# Architecture

The kiosk answers spoken questions about the Dunebridge Tech Summit 2027 in English or Arabic, with numbered sources, and can book a workshop seat by voice. Everything runs on free tiers.

The browser only records and speaks. The server does the rest: speech to text, search, the LLM and its tools, and the one route that writes bookings. The LLM never writes to the database.

## Diagram

```mermaid
flowchart LR
  subgraph Browser["Kiosk browser (Next.js page)"]
    Mic["Mic button<br/>recorder.ts"]
    Speak["Sentence splitter + speaker<br/>sentences.ts, speak.ts"]
    Cards["Answer, source cards,<br/>booking card"]
    WebSpeech["Web Speech API<br/>(STT fallback)"]
  end

  subgraph Vercel["Vercel Hobby (Node.js functions)"]
    STT["/api/stt"]
    Chat["/api/chat"]
    TTS["/api/tts<br/>(optional voice)"]
    Confirm["/api/bookings/confirm"]
    Log["/api/log"]
    Health["/api/health?deep=1"]
    RL["Rate limit<br/>10/min per hashed IP"]
  end

  subgraph Providers["Free model APIs"]
    Whisper["Groq Whisper<br/>whisper-large-v3-turbo"]
    LLM["Groq openai/gpt-oss-120b<br/>(Claude Haiku 5.5 switchable)"]
    Orpheus["Groq Orpheus TTS"]
    Embed["Voyage voyage-4<br/>(Cloudflare bge-m3 fallback)"]
  end

  subgraph Supabase["Supabase Free (Postgres)"]
    Search["hybrid_search()<br/>pgvector + full-text, RRF k=60"]
    Proposals[("booking_proposals<br/>2 min expiry")]
    ConfirmFn["confirm_booking()<br/>one transaction"]
    Bookings[("bookings")]
    ReqLog[("request_log<br/>no audio, no text, no IP")]
  end

  Mic -- "audio clip ≤15 s" --> STT --> Whisper
  Mic -. "if STT is limited" .-> WebSpeech
  STT -- text --> Chat
  WebSpeech -- text --> Chat
  Chat --> Embed
  Chat --> Search
  Chat -- "top 6 passages + 4 tools" --> LLM
  LLM -- "propose_booking" --> Proposals
  Chat -- "SSE stream" --> Cards
  Chat -- "SSE stream" --> Speak
  Speak -. "optional" .-> TTS --> Orpheus
  Cards -- "tap Confirm or say yes" --> Confirm --> ConfirmFn --> Bookings
  ConfirmFn -. "checks" .-> Proposals
  Chat --> ReqLog
  Log --> ReqLog
  Health --> Search
  RL -.- STT
  RL -.- Chat
  RL -.- TTS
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

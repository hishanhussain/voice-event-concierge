# Case study: a bilingual voice concierge for a tech conference

**Role:** solo build, design to deployment · **Stack:** Next.js, TypeScript, Supabase (pgvector + full-text), Groq (Whisper, gpt-oss-120b), Voyage embeddings, Vercel · **Live:** https://voice-event-concierge.vercel.app · **Code:** https://github.com/hishanhussain/voice-event-concierge

## The problem

At a big conference, the same questions come up all day: when do the doors open, where is the workshop room, which companies are in Hall A, is there a seat left at the afternoon workshop. A help desk can only serve one person at a time, and at an event in the Gulf, half the visitors may prefer to ask in Arabic.

I built a kiosk that answers those questions by voice, in English or Arabic, for a made-up event, the Dunebridge Tech Summit 2027. It had to meet four requirements:

- **Be right or say it doesn't know.** A wrong room or time sends someone across the venue. Every fact has to come from the event data, with a source the visitor can check.
- **Feel like a conversation.** The kiosk should start talking quickly instead of making the visitor wait for the whole answer.
- **Be safe with actions.** It can book workshop seats, so a misheard word or a confused model must never book something by mistake.
- **Cost nothing to run.** It's a public demo, so every service runs on a free plan, with no card on any account.

## Approach

**Retrieval: hybrid search, measured.** The event data (an agenda, speaker bios, an exhibitor list, FAQs and a venue guide PDF) is chunked and embedded into Supabase. Each question runs one SQL function that merges a pgvector search with a Postgres full-text search, using reciprocal rank fusion. Keyword search matters here because visitors ask for exact names: booth codes, company names, session titles. The full-text index uses the `simple` configuration, because the default English stemmer mangles Arabic. If no passage is similar enough to the question, the LLM is never called and the kiosk gives a fixed "please ask the Help Desk" answer, so it has no chance to guess.

**Generation: cited, tool-using, in the visitor's language.** The top six passages go to the model numbered, and the prompt requires a `[n]` citation on every fact; the UI turns those into source cards. Questions about the schedule, exhibitors or directions go through four tools that query structured data rather than prose. The answer streams back and is spoken sentence by sentence as soon as each sentence is complete, so the visitor hears the first sentence while the rest is still being written.

**Actions: the model can only propose.** The model has no tool that books anything. `propose_booking` saves a pending proposal that expires in two minutes. The kiosk reads the details back, and only a separate route, triggered by the visitor tapping Confirm or saying a clear yes, books the seat. That route checks the proposal and the seat count and writes the booking in one database transaction.

**Measurement before tuning.** I wrote an eval harness before the final round of fixes. It runs 40 questions in English and Arabic against the running app, including questions the data cannot answer. It scores retrieval hit@5, answer accuracy with an LLM judge, correct and wrong refusals, tool choice, booking safety, latency per stage, and cost per answer. The judge is a different free model from the one that answers. The harness can also switch the app to vector-only search through a secret header, so hybrid and vector-only search can be compared on the same questions.

**Operating on free tiers.** Every provider call goes through a switch, so if a limit is hit, one env var moves it to a free fallback: the browser's own speech recognition, a second embedding provider, or a calm "busy, please try again" answer. Public routes are rate limited per IP, using a hash so no IP is stored. A daily GitHub Actions job runs one real search so the free database is never paused for inactivity.

## Results

> **Pending M14.** Filled in from `eval/report.md` after the full eval run: answer accuracy, retrieval hit@5, refusal rates, tool accuracy, booking safety, hybrid vs vector-only, latency (median and p95 per stage) and cost per answer. Every number here will match a file in `eval/results/`.

## What I learned

- **An eval changes what you fix.** Once every question had a score, I stopped tuning the prompt on the last question I happened to try. One failure looked like a retrieval miss but turned out to be the model listing exhibitors from the passages instead of calling the exhibitor tool. A rule alone didn't fix it; a rule with a concrete example did, and the eval showed it.
- **The judge needs its own spec.** At first the LLM judge marked correct answers wrong for leaving out facts the question never asked for. I rewrote its instructions to require only the facts that answer the question, with worked examples, and moved the checks that code can do itself (a booking card for the right session, the fixed Help Desk answer) out of the judge.
- **Measure free limits yourself.** The limits I found in practice were tighter than the ones I first wrote down, and they were per model. That shaped the design: the judge runs on a different model from the kiosk so that evals don't use up the kiosk's quota, and the eval paces itself to stay inside the token and request limits.
- **Arabic needs its own testing.** Whisper sometimes labelled Gulf Arabic as another language (Icelandic, or Hindi written in Latin letters), and an Arabic question containing an English brand name as English. I tuned how the kiosk weighs Whisper's language scores using real phone recordings, logged in a test-only table that is now switched off in production.
- **Keep the model away from writes.** The two-step booking made the safety question easy to answer and easy to test: the model only has tools that read data or save a pending proposal, so it can't book anything. Safety became something to check in the design, not something to hope for from the prompt.

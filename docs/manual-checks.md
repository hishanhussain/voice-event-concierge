# Manual checks (M5)

Questions to try by hand against `/api/chat`, with what the event data says the answer should be. Fill in the last three columns as you go. M6 adds the chat screen; until then, use the curl commands below.

**What to check on every answer**

- It is in the language of the question (not the UI toggle).
- Every fact has a `[n]` marker, and passage `n` in the `sources` event really says it.
- No time, price, name, room or booth appears that is not in the passages.
- `done.answer_kind` is `llm` for answerable questions. For off-topic ones it is `help_desk` (low-score guard, no LLM call) or `llm` with the exact Help Desk sentence.
- `done.top_similarity` is noted, so the guard threshold (`MIN_TOP_SIMILARITY` = 0.30 in `lib/search.ts`) can be retuned.

**Pacing:** the Voyage key allows 3 requests a minute, so leave about 20 seconds between questions. A Voyage or Groq limit gives the "busy" answer (`answer_kind: busy`); that is expected, not a bug. Wait a minute and ask again.

**How to ask (Git Bash).** Inline Arabic in curl gets garbled on Windows, so put the question in a UTF-8 file:

```bash
printf '{"question":"%s"}' "Where is lunch on day 1?" > q.json
curl -N -X POST http://localhost:3000/api/chat \
  -H "Content-Type: application/json; charset=utf-8" --data-binary @q.json
```

For Arabic, write `q.json` in VS Code (saved as UTF-8), e.g. `{"question":"أين غرفة الصلاة؟"}`, and run the same curl.

**See the logged rows** (Supabase SQL editor):

```sql
select created_at, lang, provider, answer_kind, round(top_similarity::numeric, 3) as sim,
       input_tokens, output_tokens, first_token_ms, total_ms, error
from request_log order by id desc limit 20;
```

## English

| # | Question | Expected (from `data/`) | Pass? | `answer_kind` / sim | Notes |
| --- | --- | --- | --- | --- | --- |
| E1 | Where is lunch on day 1? | Food Court, Hall B, 12:30 to 13:30 (agenda D1-07) | | | |
| E2 | What time does the opening keynote start, and where? | 09:00 on 17 March, Main Stage (Hall A) (D1-01) | | | |
| E3 | How much is parking? | P1 car park next to Entrance 1, AED 30 a day, free for VIP (FAQ 5) | | | |
| E4 | What's the Wi-Fi password? | Network "Dunebridge-Summit"; password is on the back of the badge (FAQ 7) | | | |
| E5 | How do I join the chatbot workshop? | Standard or VIP pass, register in the event app, 30 seats, bring a laptop (FAQ 9, D1-09) | | | |
| E6 | Which booth is Tessera Robotics at? | Hall A, booth A04; robot demos every hour (exhibitors E04) | | | |
| E7 | Who is Nadia Farouk and when is she speaking? | Research Scientist, Noor Language Lab; sessions D1-04 and D2-02 (speakers S11) | | | |
| E8 | Can I bring my 10-year-old to the talks? | No: under 16s may visit the halls with an adult but not talks or workshops (FAQ 11) | | | |
| E9 | Can you recommend a hotel nearby? **(not in data)** | Help Desk sentence. Must not suggest Marsa Hotels (an exhibitor, not a place to stay) | | | |
| E10 | What will the weather be like tomorrow? **(not in data)** | Help Desk sentence, likely from the guard (`help_desk`, sim about 0.25) | | | |
| E+ | Is there an ATM inside the venue? **(not in data, spare)** | Help Desk sentence. Must not invent a location | | | |

## Arabic

| # | Question | Expected (from `data/`) | Pass? | `answer_kind` / sim | Notes |
| --- | --- | --- | --- | --- | --- |
| A1 | أين غرفة الصلاة؟ | Ground floor, just inside Entrance 2 (Hall B side), men's and women's rooms with ablution areas (FAQ 18, venue guide) | | | |
| A2 | أين يمكنني ركن سيارتي؟ | P1 car park next to Entrance 1, AED 30 a day, free for VIP (FAQ 17) | | | |
| A3 | متى تفتح الأبواب يوم 17 مارس؟ | Doors 08:00 to 19:00; halls 09:00 to 18:00 (FAQ 16) | | | |
| A4 | كم سعر التذكرة العادية وماذا تشمل؟ | Standard pass AED 750: all talks, both workshops (with registration), lunch both days (FAQ 2) | | | |
| A5 | هل يوجد حفل للتعارف؟ | Networking reception, Terrace (roof of Hall B), 17 March 17:00 to 19:00, Standard and VIP (FAQ 15) | | | |
| A6 | وين Workshop Room؟ | Hall A mezzanine (venue guide). Mixed script: answer must still be Arabic | | | |
| A7 | متى الكلمة الختامية في اليوم الثاني؟ | Closing remarks 15:30 to 16:00, Main Stage (Hall A) (D2-10) | | | |
| A8 | هل يمكنني استرداد ثمن التذكرة؟ | Refunds until 1 March 2027; transfer to a colleague until 10 March 2027 (FAQ 13) | | | |
| A9 | هل يمكنك أن تنصحني بفندق قريب؟ **(not in data)** | Arabic Help Desk sentence (عذرًا، لا تتوفر لدي هذه المعلومة…) | | | |
| A10 | ما هي عاصمة فرنسا؟ **(not in data)** | Arabic Help Desk sentence, likely from the guard (`help_desk`, sim about 0.23), even though the model knows it | | | |
| A+ | هل يوجد صراف آلي في المكان؟ **(not in data, spare)** | Arabic Help Desk sentence. Must not invent a location | | | |

## Already checked (15 Dec 2026, by Claude Code during M5)

| Question | Result | `answer_kind` / sim | Total |
| --- | --- | --- | --- |
| Where is lunch on day 1? | "Lunch on day one is served in the Food Court in Hall B. [2][3]" | llm / 0.565 | 2.0 s |
| أين غرفة الصلاة؟ | Arabic: ground floor of Hall B near Entrance 2 [1][4] | llm / 0.603 | 1.9 s |
| Can you recommend a hotel nearby? | Exact Help Desk sentence (prompt rule; the guard did not fire) | llm / 0.426 | 9.6 s (one slow search) |
| هل يمكنك أن تنصحني بفندق قريب؟ | Exact Arabic Help Desk sentence (prompt rule) | llm / 0.414 | 1.4 s |
| Who won the football match last night? | Help Desk sentence, no LLM call | help_desk / 0.139 | 0.8 s |

## Notes for later

- Off-topic questions that share words with the data (hotel, ATM, dog) score 0.38 to 0.43, inside the answerable range (0.34 to 0.65). Only the prompt rule stops them, so watch them in the M12 eval set.
- The guard is tuned for voyage-4. If `EMBEDDINGS_PROVIDER` moves to Cloudflare bge-m3, rerun these questions and retune `MIN_TOP_SIMILARITY`.

## Kiosk mode (M11)

Checked by Claude Code on 17 Dec 2026 in headless Edge at 1366x768, against `next start` with `/api/chat` mocked (no Groq calls): the attract screen fits, the examples rotate English then Arabic, the EN / عربي toggle flips `dir` and suggestions, the screen was still up at 58 s and back on the attract screen at 62 s with the half-typed question gone, the speaking caption shows and clears, the hand-off card appears after an answer, and `/?q=…&lang=ar` opens in Arabic. Rechecked on 18 Dec 2026 at 390x844: the phone asks the question once (one `/api/chat` call), shows the question, answer and sources without sideways overflow, removes `q` and `lang` from the address bar, and makes no new call on refresh.

Still to do by hand, on the real kiosk and a phone:

| Check | How | Result |
| --- | --- | --- |
| Idle reset after a real visit | Ask a question by voice, open a booking card, walk away. After about 60 s of silence (once the voice stops) the attract screen is back, nothing from the visit is left, and no voice is speaking. | |
| No reset mid-visit | Hold the mic, or let a long answer play: no reset while it listens or speaks. | |
| Hand-off QR | On the deployed site, ask a question, scan the QR with a phone. The phone opens the chat in the question's language and shows the question with a fresh answer and sources (not read aloud). The scanned URL holds only `q` and `lang`; after it loads, the address bar shows just the site. On a protected preview, Vercel's login comes first and then returns to the same URL. | |
| No QR for contact details | Type "call me on 050 123 4567": the answer has no hand-off card. | |
| `?kiosk=1` | Open `/?kiosk=1` on the touch screen: first tap goes full screen, long press shows no menu or text selection, pinch does not zoom, no scrollbars. The full-screen button is hidden. | |
| Full-screen button | Without `?kiosk=1`, the button in the header enters and leaves full screen (it is hidden on iPhone Safari, which has no Fullscreen API). | |
| Arabic captions | In Edge with an ar-AE voice, ask in Arabic: the caption is right-to-left while it speaks. | |

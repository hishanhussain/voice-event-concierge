# Portfolio notes

The CV entry and the demo video's shot list. Numbers come from [`eval/report.md`](../eval/report.md) only.

## CV entry

**Voice Event Concierge** (Next.js, TypeScript, Supabase pgvector, Groq, Vercel): a bilingual English/Arabic voice kiosk with hybrid RAG, cited spoken answers, tool calling and a two-step booking the model cannot complete on its own, running at $0 on free tiers.
Built a 40-question eval harness with an LLM judge: 35/40 correct, 10/10 unanswerable questions refused with 0 wrong refusals, 100% retrieval hit@5, 1.2 s median server time.

## 90-second shot list

The recording is automated: `npm run demo:clips`, `npm run demo:record` and `npm run demo:edit` (questions and captions in [`scripts/demo/shots.ts`](../scripts/demo/shots.ts)). The 30-second pauses between questions, which keep Voyage under 3 requests a minute, are cut out in the edit. Timings below are targets for the cut.

| Time | Shot | On screen | Caption |
| --- | --- | --- | --- |
| 0:00–0:05 | Attract screen | The kiosk's welcome in English and Arabic | A voice concierge for a tech summit · English and Arabic |
| 0:05–0:22 | English voice question | "Where can I park, and how much does it cost?" is transcribed, and the answer is spoken with `[1]` markers | Asked by voice → Whisper → hybrid search → spoken answer with sources |
| 0:22–0:30 | Source card | Tap `[1]`: the passage it came from opens | Every fact is cited: tap [1] to see the passage it came from |
| 0:30–0:45 | Booking | "Please book me a seat at the Prompt clinic workshop." A card appears and the details are read back | The model can only propose a booking: it reads the details back |
| 0:45–0:53 | Confirm | "Yes, please." The booking code appears | The seat is booked only after the visitor says yes |
| 0:53–1:03 | Not in the data | "Can you recommend a hotel near the venue?" gets the Help Desk answer | Not in the event data → it says so and points to the Help Desk |
| 1:03–1:18 | Arabic voice question | "متى تفتح الأبواب يوم السابع عشر من مارس؟" The screen turns right-to-left and the answer is spoken in Arabic | Arabic: right-to-left screen, answer spoken in Arabic |
| 1:18–1:30 | Eval table | The README's eval results table | 40-question eval: 35/40 correct, 10/10 refusals, $0 per answer |

After recording, put the video link on the README's "90-second video" line, and set `NEXT_PUBLIC_DEMO_VIDEO_URL` on Vercel so the daily-limit card links to it.

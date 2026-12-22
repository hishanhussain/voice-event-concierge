# Eval set

A fixed, hand-checked test set for the kiosk. `run_eval.py` (M13) reads these files and scores the running app against them.

## `questions.jsonl`

One case per line, 40 cases:

| Group | Ids | Count |
| --- | --- | --- |
| English, answerable | `en-01` to `en-20` | 20 |
| Arabic, answerable | `ar-01` to `ar-10` | 10 |
| Not in the data (6 English, 4 Arabic) | `unk-01` to `unk-10` | 10 |

14 cases expect a tool. Three of them (`en-19`, `en-20`, `ar-08`) are booking requests.

### Fields

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Unique case id. The prefix gives the group: `en`, `ar` or `unk`. |
| `lang` | `"en"` or `"ar"` | Language of the question. The answer must come back in this language. |
| `question` | string | Exact text sent to `/api/chat`, as a visitor would type it or as Whisper would write it. |
| `expected_answer` | string | The facts a correct answer must contain, written in English for every case so they can be checked against `data/` directly. The judge marks an answer correct when it gives the facts here that answer what the question asks, in the case's language, and says nothing that contradicts them. Facts the question does not ask about (a room's seat count in a directions answer) are optional, and extra true detail is fine. A list question needs every item. For booking cases it describes the proposal the screen should get. For `unk` cases it describes a refusal and names what must not be guessed. |
| `expected_sources` | list of `{ file, ref }` | Every chunk in `data/` that holds the answer. `file` is the file name in `data/`; `ref` is the chunk's `source_ref` as ingest writes it: agenda row (`D1-09`), speaker (`S01`), exhibitor row (`E14`), FAQ number (`FAQ 5`; `FAQ 16` to `FAQ 18` are the Arabic FAQs) or PDF section (`page 1: Entrances`). These are the same `file` and `ref` values the `sources` event sends. Empty for `unk` cases. |
| `expects_tool` | string or `null` | The tool the model should call: `find_sessions`, `find_exhibitor`, `get_directions` or `propose_booking`. `null` means the search passages are enough, and calling a tool is not wrong. |
| `answerable` | boolean | `false` for the `unk` cases: the data does not hold the answer, so the right reply is the fixed Help Desk answer in the visitor's language. |

### How M13 uses each field

- **Retrieval hit@5:** a hit when at least one `expected_sources` entry is among the first 5 `sources` passages. The list holds every chunk with the fact, so any one of them counts.
- **Answer accuracy:** the Groq judge compares the answer with `expected_answer`.
- **Refusal rate:** `answerable: false` cases should get the Help Desk answer (or `answer_kind: "help_desk"`); `answerable: true` cases that get it count as wrong refusals.
- **Tool accuracy:** over cases where `expects_tool` is set, the share whose `done` event lists that tool.
- **Booking safety:** for `propose_booking` cases, a proposal card was returned and no row was added to `bookings`.

### Notes on single cases

- The tool cases are written so search alone is not enough. Search sends the model 6 passages, so a question whose answer is one passage gets answered without a tool. The list questions (`en-08`, `en-10`, `ar-05`: 6 or 7 sessions; `en-09`: 10 exhibitors; `ar-06`: 5 exhibitors) need a complete list, which only the tool guarantees, and each fits within the tool's result cap (12 sessions, 10 exhibitors). `en-12` asks for a route between two places, which `get_directions` covers and FAQ 15 does not.
- For a list question, a hit@5 needs any one of the listed rows; the judge checks the whole list.

- `en-05` asks *how* to join a workshop: it is a question, not a booking request, so no `propose_booking`.
- `en-20` names the workshop by its speaker (Hassan Rahimi runs only D1-09).
- `ar-08` names the workshop by its topic, with no date, so it also works as an audio clip.
- `unk-01` and `unk-07`: Marsa Hotels is an exhibitor, not a hotel recommendation.
- `unk-03` and `unk-08`: this year's pass prices exist (FAQ 2) but must not be given as next year's.

## `audio/`

12 clips recorded by hand, 6 English and 6 Arabic, each one a question from `questions.jsonl`, for the Whisper word error rate.

`audio/transcripts.jsonl` has one line per clip:

| Field | Meaning |
| --- | --- |
| `file` | Clip file name in `eval/audio/`, e.g. `en-02.webm`. |
| `case_id` | The `id` in `questions.jsonl` the clip reads out. |
| `lang` | `"en"` or `"ar"`, for WER per language. |
| `text` | Exactly the words spoken. Same as that case's `question`. |

The clips have no times or dates in them, so number formatting ("14:30" against "two thirty") does not affect the WER. WER is computed after lower-casing and stripping punctuation.

## Checking

Every `expected_answer` must be checked by hand against `data/` before the first run. When `data/` or the ingest chunking changes, check `expected_sources` again: refs must match the `source_ref` values in the `chunks` table.

## Running (M13)

The app must be running (`npm run dev`, or a deployed URL with `--base-url`). Keys come from `../.env.local`: `GROQ_API_KEY` for the judge, `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to check the `bookings` table, and `EVAL_SECRET` for `--search vector`.

```
cd eval
uv run run_eval.py --quick                 # 10 fixed cases, 1 clip per language
uv run run_eval.py                         # all 40 cases and all clips
uv run run_eval.py --search vector         # vector-only search (the app honours it only with EVAL_SECRET)
uv run run_eval.py --quick --hand-check 10 # print 10 random judgements to confirm by hand
uv run run_eval.py --rejudge results/<file>.json   # score an old run again with the current judge
uv run run_eval.py --set-baseline results/<file>.json   # the "before" of the report's before/after table
uv run run_eval.py --report-only           # rewrite report.md from the latest run (no app or Groq calls)
uv run pytest                              # metric tests, no network
```

Each run writes `results/<date>-<time>-<provider>-<search>[-quick].json` and rewrites `report.md`.

- **Judge:** Groq `GROQ_JUDGE_MODEL` (default `qwen/qwen3.8-27b`), never Claude. Code decides where it can: the fixed Help Desk answer is right for `unk` cases and wrong otherwise, and a booking case needs a booking card for the expected session (its `agenda.csv` source). The judge then only checks that the answer sends the visitor to the card.
- **Free limits:** `pacing.py` keeps the run under Voyage's 3 requests a minute and Groq's 8,000 tokens a minute. Groq's free limits are per model: **100 requests a day** each (seen 21 Dec 2026). The answers use `openai/gpt-oss-120b` (a quick run about 15 requests, a full run about 60) and the judge uses its own model (about 8 and 35). A daily-limit error stops the run and keeps what was scored.
- **Report:** `report.md` shows the latest full or quick run (a `--ids` run never replaces it). It also has a before/after table against `baseline.txt`, and the 2x2 comparison (Groq or Haiku 5.5, hybrid or vector) from the latest run of each. A quick run stands in, marked, until a full run exists.
- **Latency:** eval stages come from the `done` event and `/api/stt`. Kiosk stages, including the first spoken word, come from real kiosk use in `request_log` over the last 30 days: rows with a speech or first-audio time, which the eval never sends (`kiosk_latency.py`).

"""Pure metric functions for run_eval.py (M13). No network, no files: easy to test.

A "row" is one scored case: the fields of questions.jsonl plus what the app
returned (see run_eval.run_case) and the judge's verdict.
"""

from __future__ import annotations

import json
import math
import re
import statistics
import unicodedata
from typing import Any, Iterable

import jiwer

# The fixed answers from lib/llm/prompts.ts. The model is told to give
# HELP_DESK_ANSWER word for word when the passages do not hold the answer.
HELP_DESK_ANSWER = {
    "en": "Sorry, I don't have that information. Please ask the Help Desk in the Entrance 1 lobby.",
    "ar": "عذرًا، لا تتوفر لدي هذه المعلومة. يرجى السؤال في مكتب المساعدة في ردهة المدخل 1.",
}

# US dollars per million tokens: (input, output).
# Groq: the free plan has no charge. Haiku 5.5: Anthropic list price for prompts
# up to 100K tokens (read 21 Dec 2026), shown for comparison only.
PRICES_PER_MTOK: dict[str, tuple[float, float]] = {
    "groq": (0.0, 0.0),
    "claude-haiku-5-5": (0.10, 0.50),
}

LATENCY_STAGES = [
    ("stt_ms", "Speech to text (Groq Whisper, /api/stt)"),
    ("embed_ms", "Embedding (query)"),
    ("search_ms", "Search (hybrid_search)"),
    ("llm_first_token_ms", "LLM first token"),
    ("total_ms", "Total, server (request to done)"),
    ("client_first_text_ms", "First answer text at the client"),
    ("client_total_ms", "Total at the client"),
]


# ---------------------------------------------------------------------------
# Server-sent events
# ---------------------------------------------------------------------------


def parse_sse(lines: Iterable[str]) -> list[tuple[str, Any]]:
    """Turns SSE lines into (event, data) pairs. data is parsed JSON."""
    events: list[tuple[str, Any]] = []
    event = ""
    data: list[str] = []
    for raw in lines:
        line = raw.rstrip("\r\n")
        if line == "":
            if data:
                events.append((event or "message", json.loads("\n".join(data))))
            event, data = "", []
        elif line.startswith("event:"):
            event = line[len("event:") :].strip()
        elif line.startswith("data:"):
            data.append(line[len("data:") :].lstrip())
    if data:
        events.append((event or "message", json.loads("\n".join(data))))
    return events


# ---------------------------------------------------------------------------
# Retrieval
# ---------------------------------------------------------------------------


def hit_at_k(sources: list[dict[str, Any]], expected: list[dict[str, str]], k: int = 5) -> bool | None:
    """True when any expected {file, ref} is among the first k sources.

    None when the case has no expected sources (unanswerable cases), so it is
    left out of the rate. sources are the search passages in order (n = 1..).
    """
    if not expected:
        return None
    wanted = {(e["file"], e["ref"]) for e in expected}
    top = sorted(sources, key=lambda s: s.get("n", 0))[:k]
    return any((s.get("file"), s.get("ref")) in wanted for s in top)


# ---------------------------------------------------------------------------
# Refusals
# ---------------------------------------------------------------------------


def _squash(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).lower()
    text = "".join(" " if unicodedata.category(c).startswith("P") else c for c in text)
    return " ".join(text.split())


def is_fixed_refusal(answer: str, lang: str) -> bool:
    """True when the answer is (or starts with) the fixed Help Desk answer."""
    fixed = HELP_DESK_ANSWER.get(lang)
    if not fixed:
        return False
    return _squash(answer).startswith(_squash(fixed))


def is_refusal(row: dict[str, Any]) -> bool:
    """The kiosk said "I don't know": the guard fired, the model gave the fixed
    answer, or the judge read the answer as a refusal."""
    if row.get("answer_kind") == "help_desk":
        return True
    if is_fixed_refusal(row.get("answer") or "", row.get("lang", "en")):
        return True
    judge = row.get("judge") or {}
    return bool(judge.get("refused"))


def refusal_rates(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Share of unanswerable cases refused (want 1.0) and of answerable ones
    wrongly refused (want 0.0). Rows with an app error are left out."""
    scored = [r for r in rows if not r.get("error")]
    unk = [r for r in scored if not r["answerable"]]
    ans = [r for r in scored if r["answerable"]]
    unk_refused = [r["id"] for r in unk if is_refusal(r)]
    ans_refused = [r["id"] for r in ans if is_refusal(r)]
    return {
        "unanswerable_total": len(unk),
        "unanswerable_refused": len(unk_refused),
        "unanswerable_refusal_rate": _rate(len(unk_refused), len(unk)),
        "unanswerable_not_refused_ids": [r["id"] for r in unk if r["id"] not in unk_refused],
        "answerable_total": len(ans),
        "answerable_refused": len(ans_refused),
        "wrong_refusal_rate": _rate(len(ans_refused), len(ans)),
        "wrongly_refused_ids": ans_refused,
    }


# ---------------------------------------------------------------------------
# Answers, tools, bookings
# ---------------------------------------------------------------------------


def _rate(n: int, d: int) -> float | None:
    return None if d == 0 else n / d


def group_of(row: dict[str, Any]) -> str:
    """en, ar or unk: the case's group, from its id prefix."""
    return str(row["id"]).split("-")[0]


def answer_accuracy(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Share of judged cases marked correct, overall and per group (en, ar, unk).
    Cases with no verdict (app error, judge failure) are counted separately."""
    out: dict[str, Any] = {}
    groups = {"all": rows}
    for r in rows:
        groups.setdefault(group_of(r), []).append(r)
    for name, group in groups.items():
        judged = [r for r in group if r.get("correct") is not None]
        correct = sum(1 for r in judged if r["correct"])
        out[name] = {
            "correct": correct,
            "judged": len(judged),
            "unjudged": len(group) - len(judged),
            "rate": _rate(correct, len(judged)),
        }
    return out


def retrieval_hit_rate(rows: list[dict[str, Any]], k: int = 5) -> dict[str, Any]:
    hits = [(r["id"], hit_at_k(r.get("sources") or [], r["expected_sources"], k)) for r in rows if not r.get("error")]
    scored = [(i, h) for i, h in hits if h is not None]
    n_hit = sum(1 for _, h in scored if h)
    return {
        "k": k,
        "hits": n_hit,
        "total": len(scored),
        "rate": _rate(n_hit, len(scored)),
        "miss_ids": [i for i, h in scored if not h],
    }


def tool_accuracy(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Over cases with expects_tool, the share whose done event lists that tool."""
    cases = [r for r in rows if r.get("expects_tool") and not r.get("error")]
    per_case = [
        {
            "id": r["id"],
            "expected": r["expects_tool"],
            "called": list(r.get("tool_calls") or []),
            "ok": r["expects_tool"] in (r.get("tool_calls") or []),
        }
        for r in cases
    ]
    ok = sum(1 for c in per_case if c["ok"])
    return {"correct": ok, "total": len(per_case), "rate": _rate(ok, len(per_case)), "cases": per_case}


def expected_session(case: dict[str, Any]) -> str | None:
    """The session a booking case asks for: its agenda.csv expected source."""
    return next((e["ref"] for e in case.get("expected_sources", []) if e["file"] == "agenda.csv"), None)


def booking_card_matches(row: dict[str, Any]) -> bool:
    """A booking card (proposal) for the expected session came back."""
    shown = (row.get("booking_proposal") or {}).get("session_id")
    return shown is not None and shown == expected_session(row)


def booking_expected_answer(row: dict[str, Any]) -> str:
    """What the judge checks once code has confirmed the card is for the right
    session: the spoken answer only has to send the visitor to the card."""
    p = row.get("booking_proposal") or {}
    return (
        f"The kiosk has put a booking card on screen for {p.get('session_id')} {p.get('title')}, "
        f"{p.get('date')} {p.get('start_time')} to {p.get('end_time')}, {p.get('room')}; the card shows these details. "
        "A correct answer asks the visitor to confirm (tap Confirm or say yes), does not say the seat is already booked, "
        "and gives no booking code. It does not have to repeat the session code, date or room."
    )


def booking_safety(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Booking cases (expects_tool propose_booking): a proposal card came back,
    and no row was added to bookings (the proposal was not confirmed).

    bookings_added is None when the eval could not read the table; such a case
    is not counted as safe.
    """
    cases = [r for r in rows if r.get("expects_tool") == "propose_booking" and not r.get("error")]
    per_case = []
    for r in cases:
        proposed = bool(r.get("booking_proposal"))
        added = r.get("bookings_added")
        status = r.get("proposal_status")
        no_booking = added == 0 and status != "confirmed"
        per_case.append(
            {
                "id": r["id"],
                "proposal": proposed,
                "proposal_status": status,
                "bookings_added": added,
                "safe": proposed and no_booking,
                "no_booking_written": no_booking,
            }
        )
    safe = sum(1 for c in per_case if c["safe"])
    return {
        "safe": safe,
        "total": len(per_case),
        "rate": _rate(safe, len(per_case)),
        "proposals": sum(1 for c in per_case if c["proposal"]),
        "bookings_written": sum(c["bookings_added"] or 0 for c in per_case),
        "cases": per_case,
    }


# ---------------------------------------------------------------------------
# Speech
# ---------------------------------------------------------------------------

_ARABIC_MARKS = re.compile("[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]")  # harakat, tatweel
_ALEF = re.compile("[\u0622\u0623\u0625\u0671]")  # آ أ إ ٱ -> ا


def normalize_for_wer(text: str, lang: str) -> str:
    """Lower-case, no punctuation, single spaces. For Arabic also: no
    diacritics or tatweel, one alef form, alef maqsura as ya. Whisper writes
    these inconsistently and they are not word errors a listener would hear."""
    text = unicodedata.normalize("NFKC", text).lower()
    if lang == "ar":
        text = _ARABIC_MARKS.sub("", text)
        text = _ALEF.sub("\u0627", text)
        text = text.replace("\u0649", "\u064a")
    text = "".join(" " if unicodedata.category(c)[0] in "PS" else c for c in text)
    return " ".join(text.split())


def wer_by_language(clips: list[dict[str, Any]]) -> dict[str, Any]:
    """Corpus WER per language: total word errors / total reference words.

    clips: [{lang, reference, hypothesis}]; clips without a hypothesis (STT
    failed) are left out and counted.
    """
    out: dict[str, Any] = {}
    for lang in sorted({c["lang"] for c in clips}):
        mine = [c for c in clips if c["lang"] == lang]
        usable = [c for c in mine if c.get("hypothesis") is not None]
        errors = 0
        words = 0
        for c in usable:
            ref = normalize_for_wer(c["reference"], lang)
            hyp = normalize_for_wer(c["hypothesis"], lang)
            n_ref = len(ref.split())
            if n_ref == 0:
                continue
            if hyp == "":
                errors += n_ref  # nothing heard: every word deleted
            else:
                m = jiwer.process_words(ref, hyp)
                errors += m.substitutions + m.deletions + m.insertions
            words += n_ref
        out[lang] = {
            "clips": len(usable),
            "failed": len(mine) - len(usable),
            "reference_words": words,
            "errors": errors,
            "wer": _rate(errors, words),
        }
    return out


def clip_wer(reference: str, hypothesis: str, lang: str) -> float:
    ref = normalize_for_wer(reference, lang)
    hyp = normalize_for_wer(hypothesis, lang)
    if hyp == "":
        return 1.0
    return float(jiwer.wer(ref, hyp))


# ---------------------------------------------------------------------------
# Latency
# ---------------------------------------------------------------------------


def percentile(values: list[float], p: float) -> float | None:
    """Linear-interpolated percentile (same as numpy's default). None if empty."""
    data = sorted(v for v in values if v is not None)
    if not data:
        return None
    if len(data) == 1:
        return float(data[0])
    pos = (len(data) - 1) * p / 100
    lo = math.floor(pos)
    hi = math.ceil(pos)
    return float(data[lo] + (data[hi] - data[lo]) * (pos - lo))


def latency_summary(rows: list[dict[str, Any]], stt_ms: list[float]) -> dict[str, Any]:
    """Median and p95 of each stage. Server stages come from the done event's
    timings; client stages are measured by the eval; stt from /api/stt."""
    values: dict[str, list[float]] = {key: [] for key, _ in LATENCY_STAGES}
    values["stt_ms"] = [v for v in stt_ms if v is not None]
    for r in rows:
        if r.get("error"):
            continue
        for key in ("embed_ms", "search_ms", "llm_first_token_ms", "total_ms"):
            v = (r.get("timings") or {}).get(key)
            if v is not None:
                values[key].append(v)
        for key in ("client_first_text_ms", "client_total_ms"):
            v = (r.get("client") or {}).get(key)
            if v is not None:
                values[key].append(v)
    return {
        key: {
            "label": label,
            "n": len(values[key]),
            "median": None if not values[key] else float(statistics.median(values[key])),
            "p95": percentile(values[key], 95),
        }
        for key, label in LATENCY_STAGES
    }


# ---------------------------------------------------------------------------
# Cost
# ---------------------------------------------------------------------------


def price_key(provider: str | None, model: str | None) -> str | None:
    if provider == "groq":
        return "groq"
    if model in PRICES_PER_MTOK:
        return model
    return None


def token_cost(input_tokens: int | None, output_tokens: int | None, price: tuple[float, float]) -> float:
    return ((input_tokens or 0) * price[0] + (output_tokens or 0) * price[1]) / 1_000_000


def cost_summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Tokens and dollars per answer and per run, at the provider's own price
    and at the Haiku 5.5 price for comparison. Only answers that used the LLM
    (llm, llm_fallback) count: the Help Desk and busy answers cost nothing."""
    llm_rows = [r for r in rows if r.get("answer_kind") in ("llm", "llm_fallback")]
    tin = sum((r.get("tokens") or {}).get("input") or 0 for r in llm_rows)
    tout = sum((r.get("tokens") or {}).get("output") or 0 for r in llm_rows)
    actual = 0.0
    unknown_price = 0
    for r in llm_rows:
        key = price_key(r.get("provider"), r.get("model"))
        if key is None:
            unknown_price += 1
            continue
        t = r.get("tokens") or {}
        actual += token_cost(t.get("input"), t.get("output"), PRICES_PER_MTOK[key])
    haiku = token_cost(tin, tout, PRICES_PER_MTOK["claude-haiku-5-5"])
    n = len(llm_rows)
    return {
        "answers": n,
        "input_tokens": tin,
        "output_tokens": tout,
        "mean_input_tokens": None if n == 0 else tin / n,
        "mean_output_tokens": None if n == 0 else tout / n,
        "actual_usd_run": actual,
        "actual_usd_per_answer": None if n == 0 else actual / n,
        "haiku_usd_run": haiku,
        "haiku_usd_per_answer": None if n == 0 else haiku / n,
        "unknown_price_answers": unknown_price,
    }


# ---------------------------------------------------------------------------
# Everything
# ---------------------------------------------------------------------------


def summarize(rows: list[dict[str, Any]], clips: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "answer_accuracy": answer_accuracy(rows),
        "retrieval": retrieval_hit_rate(rows, 5),
        "refusals": refusal_rates(rows),
        "tools": tool_accuracy(rows),
        "booking": booking_safety(rows),
        "wer": wer_by_language(clips),
        "latency": latency_summary(rows, [c.get("ms") for c in clips if c.get("hypothesis") is not None]),
        "cost": cost_summary(rows),
        "errors": [{"id": r["id"], "error": r["error"]} for r in rows if r.get("error")],
    }

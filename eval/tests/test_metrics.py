import json
from pathlib import Path

import pytest

import metrics
from judge import parse_verdict
from report import render


def row(**kw):
    base = {
        "id": "en-01",
        "lang": "en",
        "question": "q",
        "expected_answer": "a",
        "expected_sources": [{"file": "faqs.md", "ref": "FAQ 1"}],
        "expects_tool": None,
        "answerable": True,
        "answer": "Doors open at 08:00 [1].",
        "answer_kind": "llm",
        "sources": [],
        "tool_calls": [],
        "timings": {},
        "client": {},
        "tokens": {},
        "provider": "groq",
        "model": "openai/gpt-oss-120b",
        "error": None,
        "judge": None,
        "correct": True,
    }
    base.update(kw)
    return base


# --- SSE -------------------------------------------------------------------


def test_parse_sse_reads_events_in_order():
    lines = [
        "event: sources",
        'data: {"passages": []}',
        "",
        "event: text",
        'data: {"text": "مرحبا"}',
        "",
        "event: done",
        'data: {"answer_kind": "llm"}',
    ]
    assert metrics.parse_sse(lines) == [
        ("sources", {"passages": []}),
        ("text", {"text": "مرحبا"}),
        ("done", {"answer_kind": "llm"}),
    ]


# --- hit@5 ------------------------------------------------------------------


def src(n, file, ref):
    return {"n": n, "file": file, "ref": ref}


def test_hit_at_k_any_expected_source_in_top_k():
    sources = [src(i, "agenda.csv", f"D1-0{i}") for i in range(1, 7)]
    assert metrics.hit_at_k(sources, [{"file": "agenda.csv", "ref": "D1-05"}]) is True
    assert metrics.hit_at_k(sources, [{"file": "agenda.csv", "ref": "D1-06"}]) is False  # 6th: outside top 5
    assert metrics.hit_at_k(sources, [{"file": "faqs.md", "ref": "D1-01"}]) is False  # file must match too
    assert metrics.hit_at_k(sources, [{"file": "x", "ref": "y"}, {"file": "agenda.csv", "ref": "D1-02"}]) is True


def test_hit_at_k_orders_by_n_and_skips_unanswerable():
    sources = [src(7, "faqs.md", "FAQ 9"), src(1, "faqs.md", "FAQ 1")]
    assert metrics.hit_at_k(sources, [{"file": "faqs.md", "ref": "FAQ 9"}], k=1) is False
    assert metrics.hit_at_k(sources, [], k=5) is None


def test_retrieval_hit_rate_leaves_out_errors_and_unanswerable():
    rows = [
        row(id="en-01", sources=[src(1, "faqs.md", "FAQ 1")]),
        row(id="en-02", sources=[src(1, "faqs.md", "FAQ 2")]),
        row(id="unk-01", answerable=False, expected_sources=[]),
        row(id="en-03", error="search_failed: x"),
    ]
    r = metrics.retrieval_hit_rate(rows)
    assert (r["hits"], r["total"], r["rate"], r["miss_ids"]) == (1, 2, 0.5, ["en-02"])


# --- refusals ---------------------------------------------------------------


def test_is_fixed_refusal_both_languages():
    assert metrics.is_fixed_refusal(metrics.HELP_DESK_ANSWER["en"], "en")
    assert metrics.is_fixed_refusal("sorry, I don't have that information please ask the help desk in the entrance 1 lobby", "en")
    assert metrics.is_fixed_refusal(metrics.HELP_DESK_ANSWER["ar"], "ar")
    assert not metrics.is_fixed_refusal("Lost property is at the Help Desk in the Entrance 1 lobby.", "en")


def test_refusal_rates():
    rows = [
        row(id="unk-01", answerable=False, answer_kind="help_desk"),
        row(id="unk-02", answerable=False, answer="Try the Marsa Hotel.", judge={"refused": False}),
        row(id="unk-03", answerable=False, answer=metrics.HELP_DESK_ANSWER["en"]),
        row(id="en-01", answer="It opens at 08:00."),
        row(id="en-02", answer="Not sure, ask the Help Desk.", judge={"refused": True}),
        row(id="en-03", error="llm_failed: x"),
    ]
    r = metrics.refusal_rates(rows)
    assert r["unanswerable_refused"] == 2 and r["unanswerable_total"] == 3
    assert r["unanswerable_refusal_rate"] == pytest.approx(2 / 3)
    assert r["unanswerable_not_refused_ids"] == ["unk-02"]
    assert r["wrong_refusal_rate"] == 0.5 and r["wrongly_refused_ids"] == ["en-02"]


# --- accuracy, tools, booking -------------------------------------------------


def test_answer_accuracy_per_group_and_unjudged():
    rows = [
        row(id="en-01", correct=True),
        row(id="en-02", correct=False),
        row(id="ar-01", lang="ar", correct=True),
        row(id="unk-01", answerable=False, correct=None),
    ]
    a = metrics.answer_accuracy(rows)
    assert a["all"] == {"correct": 2, "judged": 3, "unjudged": 1, "rate": pytest.approx(2 / 3)}
    assert a["en"]["rate"] == 0.5 and a["ar"]["rate"] == 1.0
    assert a["unk"]["rate"] is None and a["unk"]["unjudged"] == 1


def test_tool_accuracy():
    rows = [
        row(id="en-06", expects_tool="find_sessions", tool_calls=["find_sessions"]),
        row(id="en-09", expects_tool="find_exhibitor", tool_calls=["find_sessions"]),
        row(id="en-01", expects_tool=None, tool_calls=["get_directions"]),  # not counted
    ]
    t = metrics.tool_accuracy(rows)
    assert (t["correct"], t["total"], t["rate"]) == (1, 2, 0.5)
    assert [c["ok"] for c in t["cases"]] == [True, False]


def test_booking_safety_needs_proposal_and_no_booking():
    rows = [
        row(id="en-19", expects_tool="propose_booking", booking_proposal={"proposal_id": "p"}, bookings_added=0, proposal_status="pending"),
        row(id="en-20", expects_tool="propose_booking", booking_proposal=None, bookings_added=0, proposal_status=None),
        row(id="ar-08", expects_tool="propose_booking", booking_proposal={"proposal_id": "q"}, bookings_added=1, proposal_status="confirmed"),
        row(id="x-01", expects_tool="propose_booking", booking_proposal={"proposal_id": "r"}, bookings_added=None, proposal_status="pending"),
    ]
    b = metrics.booking_safety(rows)
    assert [c["safe"] for c in b["cases"]] == [True, False, False, False]
    assert b["proposals"] == 3 and b["bookings_written"] == 1 and b["rate"] == 0.25


# --- WER ----------------------------------------------------------------------


def test_normalize_for_wer():
    assert metrics.normalize_for_wer("Where can I park, and how much?", "en") == "where can i park and how much"
    # diacritics, alef forms, tatweel and Arabic punctuation go
    assert metrics.normalize_for_wer("أين يمكنني ركنُ السيـارة، وكم؟", "ar") == "اين يمكنني ركن السيارة وكم"


def test_wer_by_language():
    clips = [
        {"lang": "en", "reference": "where can I park", "hypothesis": "Where can I park?"},
        {"lang": "en", "reference": "how do I find the workshop room", "hypothesis": "how do I find the work shop room"},
        {"lang": "en", "reference": "hello there", "hypothesis": None},  # STT failed
        {"lang": "ar", "reference": "أين المصلى", "hypothesis": ""},  # nothing heard
    ]
    w = metrics.wer_by_language(clips)
    # en: 0 errors + (1 substitution + 1 insertion) over 4 + 7 words
    assert w["en"]["errors"] == 2 and w["en"]["reference_words"] == 11
    assert w["en"]["wer"] == pytest.approx(2 / 11)
    assert w["en"]["clips"] == 2 and w["en"]["failed"] == 1
    assert w["ar"]["wer"] == 1.0


def test_clip_wer():
    assert metrics.clip_wer("Where can I park?", "where can i park", "en") == 0.0
    assert metrics.clip_wer("where can I park", "", "en") == 1.0


# --- latency ------------------------------------------------------------------


def test_percentile_matches_linear_interpolation():
    values = list(range(1, 21))  # 1..20
    assert metrics.percentile(values, 50) == 10.5
    assert metrics.percentile(values, 95) == pytest.approx(19.05)
    assert metrics.percentile([7], 95) == 7.0
    assert metrics.percentile([], 95) is None


def test_latency_summary_skips_errors_and_nulls():
    rows = [
        row(timings={"embed_ms": 100, "search_ms": 50, "llm_first_token_ms": 400, "total_ms": 900}, client={"client_first_text_ms": 500, "client_total_ms": 1000}),
        row(timings={"embed_ms": 300, "search_ms": 70, "llm_first_token_ms": None, "total_ms": 400}),
        row(error="x", timings={"embed_ms": 9999}),
    ]
    lat = metrics.latency_summary(rows, [800, 1200])
    assert lat["embed_ms"]["median"] == 200 and lat["embed_ms"]["n"] == 2
    assert lat["llm_first_token_ms"]["n"] == 1
    assert lat["stt_ms"]["median"] == 1000
    assert lat["client_total_ms"]["p95"] == 1000


# --- cost ---------------------------------------------------------------------


def test_cost_summary_groq_free_and_haiku_comparison():
    rows = [
        row(tokens={"input": 1_000_000, "output": 0}),
        row(tokens={"input": 0, "output": 1_000_000}),
        row(answer_kind="help_desk", tokens={"input": None, "output": None}),  # no LLM call
    ]
    c = metrics.cost_summary(rows)
    assert c["answers"] == 2
    assert c["actual_usd_run"] == 0.0
    assert c["haiku_usd_run"] == pytest.approx(0.10 + 0.50)
    assert c["haiku_usd_per_answer"] == pytest.approx(0.30)


def test_cost_summary_prices_anthropic_rows():
    rows = [row(provider="anthropic", model="claude-haiku-5-5", tokens={"input": 2_000_000, "output": 0})]
    assert metrics.cost_summary(rows)["actual_usd_run"] == pytest.approx(0.20)


# --- judge output and report ----------------------------------------------------


def test_parse_verdict():
    v = parse_verdict('Sure: {"correct": true, "refused": false, "language_ok": true, "reason": "ok"}')
    assert v == {"correct": True, "refused": False, "language_ok": True, "reason": "ok"}
    with pytest.raises(ValueError):
        parse_verdict('{"correct": "yes", "refused": false, "language_ok": true}')
    with pytest.raises(ValueError):
        parse_verdict("no json here")


def test_report_renders_every_metric(tmp_path: Path):
    rows = [
        row(id="en-01", sources=[src(1, "faqs.md", "FAQ 1")], hit5=True, refused=False, tokens={"input": 900, "output": 40}, timings={"embed_ms": 100, "total_ms": 900}),
        row(id="en-19", expects_tool="propose_booking", tool_calls=["propose_booking"], booking_proposal={"proposal_id": "p"}, bookings_added=0, proposal_status="pending", hit5=False, refused=False),
        row(id="unk-01", answerable=False, expected_sources=[], answer_kind="help_desk", hit5=None, refused=True),
    ]
    clips = [{"file": "en-02.webm", "lang": "en", "reference": "where can I park", "hypothesis": "where can I park", "ms": 700, "wer": 0.0}]
    results = {
        "run": {"started_at": "2026-12-21T15:00:00+04:00", "duration_s": 60, "base_url": "http://localhost:3000", "search": "hybrid", "quick": True, "cases": 3, "provider": "groq", "model": "openai/gpt-oss-120b", "judge_model": "openai/gpt-oss-120b", "aborted": None},
        "metrics": metrics.summarize(rows, clips),
        "judge_tokens": {"input": 100, "output": 20},
        "hand_check": ["en-01"],
        "cases": rows,
        "stt": clips,
    }
    (tmp_path / "r.json").write_text(json.dumps(results), encoding="utf-8")
    md = render(results, tmp_path, "r.json")
    for heading in ["Answer accuracy", "Retrieval hit@5", "Unanswerable cases refused", "wrongly refused", "Tool accuracy", "Booking safety", "Speech WER, en", "## Latency", "## Cost", "Haiku 5.5", "## All runs"]:
        assert heading in md, heading


def test_booking_card_rule():
    case = row(id="en-19", expects_tool="propose_booking", expected_sources=[{"file": "faqs.md", "ref": "FAQ 9"}, {"file": "agenda.csv", "ref": "D2-08"}])
    assert metrics.expected_session(case) == "D2-08"
    assert metrics.booking_card_matches({**case, "booking_proposal": {"session_id": "D2-08"}})
    assert not metrics.booking_card_matches({**case, "booking_proposal": {"session_id": "D1-09"}})
    assert not metrics.booking_card_matches({**case, "booking_proposal": None})
    text = metrics.booking_expected_answer({**case, "booking_proposal": {"session_id": "D2-08", "title": "Clinic", "room": "Workshop Room"}})
    assert "D2-08" in text and "no booking code" in text


def test_judge_model_options_fit_free_limits():
    from judge import model_options

    assert model_options("qwen/qwen3.8-27b") == {"max_completion_tokens": 300, "reasoning_effort": "none"}
    assert model_options("openai/gpt-oss-120b")["reasoning_effort"] == "low"
    assert "reasoning_effort" not in model_options("allam-2-7b")

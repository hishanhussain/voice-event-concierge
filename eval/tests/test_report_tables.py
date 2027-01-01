import json
from pathlib import Path

import metrics
from kiosk_latency import is_kiosk_row, summarize_kiosk
from report import before_after_lines, comparison_lines, latency_lines, mode_of, render


def case(id_, correct, **kw):
    base = {
        "id": id_, "lang": "en", "question": "q", "expected_answer": "a",
        "expected_sources": [{"file": "faqs.md", "ref": "FAQ 1"}], "expects_tool": None, "answerable": True,
        "answer": "x", "answer_kind": "llm", "sources": [{"n": 1, "file": "faqs.md", "ref": "FAQ 1"}],
        "tool_calls": [], "timings": {"total_ms": 1000, "llm_first_token_ms": 400}, "client": {}, "tokens": {},
        "provider": "groq", "model": "openai/gpt-oss-120b", "error": None, "judge": None, "correct": correct,
    }
    base.update(kw)
    return base


def results(provider="groq", search="hybrid", quick=False, ids=None, cases=None):
    cases = cases if cases is not None else [case("en-01", True), case("en-02", False)]
    return {
        "run": {"started_at": "2026-12-22T16:00:00+04:00", "duration_s": 10, "base_url": "x", "search": search,
                "quick": quick, "ids": ids, "cases": len(cases), "provider": provider, "model": "m", "judge_model": "j", "aborted": None},
        "metrics": metrics.summarize(cases, []),
        "judge_tokens": {}, "hand_check": [], "cases": cases, "stt": [],
    }


def write(d: Path, name: str, r: dict) -> None:
    (d / name).write_text(json.dumps(r), encoding="utf-8")


# --- kiosk latency ------------------------------------------------------------


def test_only_kiosk_rows_count():
    assert is_kiosk_row({"stt_ms": 400, "first_audio_ms": None})
    assert is_kiosk_row({"stt_ms": None, "first_audio_ms": 3000})
    assert not is_kiosk_row({"stt_ms": None, "first_audio_ms": None, "total_ms": 900})  # an eval request


def test_summarize_kiosk_median_and_p95_per_stage():
    rows = [
        {"stt_ms": 400, "first_audio_ms": 3000, "total_ms": 1000, "first_token_ms": None},
        {"stt_ms": 600, "first_audio_ms": 4000, "total_ms": 2000, "first_token_ms": 500},
        {"stt_ms": None, "first_audio_ms": None, "total_ms": 99999},  # eval: left out
    ]
    k = summarize_kiosk(rows, days=30, fetched_at="now")
    assert k["requests"] == 2
    assert k["stages"]["stt_ms"]["median"] == 500
    assert k["stages"]["total_ms"]["median"] == 1500
    assert k["stages"]["first_audio_ms"]["p95"] == 3950
    assert k["stages"]["first_token_ms"]["n"] == 1
    assert k["stages"]["embed_ms"]["median"] is None


def test_latency_table_has_every_stage_with_eval_and_kiosk_columns():
    r = results()
    kiosk = summarize_kiosk([{"stt_ms": 400, "first_audio_ms": 3000}], days=30, fetched_at="now")
    text = "\n".join(latency_lines(r["metrics"], kiosk))
    for stage in ["Speech to text", "Embedding", "Search", "LLM first token", "Total, server", "First spoken word"]:
        assert f"| {stage} |" in text, stage
    assert "| First spoken word | not measured | not measured | 3,000 ms | 3,000 ms | 1 |" in text


# --- 2x2 comparison -----------------------------------------------------------


def test_mode_of():
    assert mode_of({"quick": True}) == "quick"
    assert mode_of({"quick": False, "ids": "en-09"}) == "ids"
    assert mode_of({"quick": False}) == "full"


def test_comparison_prefers_full_runs_and_marks_missing(tmp_path: Path):
    write(tmp_path, "2026-12-21-1500-groq-hybrid-quick.json", results(quick=True, cases=[case("en-01", False)]))
    write(tmp_path, "2026-12-22-1600-groq-hybrid.json", results())
    write(tmp_path, "2026-12-23-1600-groq-vector-ids.json", results(search="vector", ids="en-09"))  # never counts
    text = "\n".join(comparison_lines(tmp_path))
    assert "| Answer accuracy | 50% | not run | not run | not run |" in text
    assert "`2026-12-22-1600-groq-hybrid.json`" in text
    assert "ids" not in text.split("Haiku 5.5 columns")[0].split("| Run |")[1]


def test_comparison_states_hybrid_vs_vector_hit5(tmp_path: Path):
    miss = case("en-02", True, sources=[{"n": 1, "file": "x", "ref": "y"}])
    write(tmp_path, "2026-12-22-1600-groq-hybrid.json", results())
    write(tmp_path, "2026-12-23-1600-groq-vector.json", results(search="vector", cases=[case("en-01", True), miss]))
    text = "\n".join(comparison_lines(tmp_path))
    assert "Hybrid beats vector-only on hit@5 (100% vs 50%)." in text


# --- before and after -----------------------------------------------------------


def test_before_after_lists_fixed_and_broken_cases():
    before = results(cases=[case("en-01", False), case("en-02", True)])
    after = results(cases=[case("en-01", True), case("en-02", False)])
    text = "\n".join(before_after_lines(("b.json", before), ("a.json", after)))
    assert "| Metric | Before (`b.json`) | After (`a.json`) |" in text
    assert "Now correct: en-01. Now incorrect: en-02." in text
    assert "different cases" not in text


def test_before_after_warns_on_different_case_sets_and_handles_no_baseline():
    text = "\n".join(before_after_lines(("b.json", results(cases=[case("en-01", True)])), ("a.json", results())))
    assert "different cases (1 before, 2 after)" in text
    assert "--set-baseline" in "\n".join(before_after_lines(None, ("a.json", results())))


def test_after_is_the_latest_full_run_with_the_baselines_search(tmp_path: Path):
    base = results(cases=[case("en-01", False), case("en-02", False)])
    hybrid = results(cases=[case("en-01", True), case("en-02", False)])
    vector = results(search="vector", cases=[case("en-01", True), case("en-02", True)])
    write(tmp_path, "2026-12-23-0226-groq-hybrid.json", base)
    write(tmp_path, "2026-12-30-1450-groq-hybrid.json", hybrid)
    write(tmp_path, "2026-12-30-1600-groq-hybrid-ids.json", results(ids="en-02", cases=[case("en-02", True)]))  # never the after
    write(tmp_path, "2026-12-31-1139-groq-vector.json", vector)
    md = render(vector, tmp_path, "2026-12-31-1139-groq-vector.json", baseline=("2026-12-23-0226-groq-hybrid.json", base), kiosk=None)
    assert "| Metric | Before (`2026-12-23-0226-groq-hybrid.json`) | After (`2026-12-30-1450-groq-hybrid.json`) |" in md
    assert "Now correct: en-01. Now incorrect: none." in md


def test_render_includes_new_sections(tmp_path: Path):
    r = results()
    write(tmp_path, "r.json", r)
    md = render(r, tmp_path, "r.json", baseline=("r.json", r), kiosk=None)
    for heading in ["## Before and after", "## Comparison: LLM x search", "## Latency", "First spoken word", "could not be read"]:
        assert heading in md, heading


def test_rejudged_run_wins_over_its_original(tmp_path: Path):
    write(tmp_path, "2026-12-21-1534-groq-hybrid-quick.json", results(quick=True, cases=[case("en-01", False)]))
    write(tmp_path, "2026-12-21-1534-groq-hybrid-quick-rejudged.json", results(quick=True, cases=[case("en-01", True)]))
    text = "\n".join(comparison_lines(tmp_path))
    assert "| Answer accuracy | 100% |" in text
    assert "quick-rejudged.json" in text

"""Writes eval/report.md from a results JSON (and the list of earlier runs)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from kiosk_latency import KIOSK_STAGES
from metrics import LATENCY_STAGES

# The 2x2 of M14: LLM provider x search. Haiku runs need Anthropic credit (none today).
CONFIGS = [("groq", "hybrid"), ("groq", "vector"), ("anthropic", "hybrid"), ("anthropic", "vector")]
CONFIG_LABEL = {"groq": "Groq gpt-oss-120b", "anthropic": "Haiku 5.5"}


def pct(v: float | None) -> str:
    return "n/a" if v is None else f"{v * 100:.0f}%"


def ms(v: float | None) -> str:
    return "n/a" if v is None else f"{v:,.0f} ms"


def usd(v: float | None) -> str:
    if v is None:
        return "n/a"
    return "$0" if v == 0 else f"${v:.6f}"


def frac(n: int, d: int) -> str:
    return f"{n}/{d}"


def _table(header: list[str], rows: list[list[str]]) -> list[str]:
    out = ["| " + " | ".join(header) + " |", "| " + " | ".join("---" for _ in header) + " |"]
    out += ["| " + " | ".join(c.replace("|", "\\|").replace("\n", " ") for c in r) + " |" for r in rows]
    return out


def headline(results: dict[str, Any]) -> dict[str, str]:
    m = results["metrics"]
    return {
        "accuracy": pct(m["answer_accuracy"]["all"]["rate"]),
        "hit5": pct(m["retrieval"]["rate"]),
        "refusal": pct(m["refusals"]["unanswerable_refusal_rate"]),
        "wrong_refusal": pct(m["refusals"]["wrong_refusal_rate"]),
        "tools": pct(m["tools"]["rate"]),
        "booking": pct(m["booking"]["rate"]),
    }


def mode_of(run: dict[str, Any]) -> str:
    """full (all cases), quick (the 10 fixed cases) or ids (a hand-picked few)."""
    if run.get("ids"):
        return "ids"
    return "quick" if run.get("quick") else "full"


def load_runs(results_dir: Path) -> list[tuple[str, dict[str, Any]]]:
    """Every readable results file, oldest first (file names start with the date)."""
    out = []
    for path in sorted(results_dir.glob("*.json"), key=lambda p: p.stem):  # a -rejudged file after its run
        try:
            r = json.loads(path.read_text(encoding="utf-8"))
            headline(r)
        except (OSError, ValueError, KeyError):
            continue
        out.append((path.name, r))
    return out


def scoreboard(r: dict[str, Any]) -> list[tuple[str, str]]:
    """The numbers compared across runs, as (label, value) rows."""
    m = r["metrics"]
    h = headline(r)
    lat = m["latency"]
    wer = m.get("wer") or {}
    return [
        ("Answer accuracy", h["accuracy"]),
        ("Retrieval hit@5", h["hit5"]),
        ("Unanswerable refused", h["refusal"]),
        ("Answerable wrongly refused", h["wrong_refusal"]),
        ("Tool accuracy", h["tools"]),
        ("Booking safety", h["booking"]),
        ("Speech WER, en", pct((wer.get("en") or {}).get("wer"))),
        ("Speech WER, ar", pct((wer.get("ar") or {}).get("wer"))),
        ("LLM first token, median", ms(lat["llm_first_token_ms"]["median"])),
        ("Total, server, median", ms(lat["total_ms"]["median"])),
        ("Total, server, p95", ms(lat["total_ms"]["p95"])),
        ("Cost per answer (actual)", usd(m["cost"]["actual_usd_per_answer"])),
    ]


def comparison_lines(results_dir: Path) -> list[str]:
    """The 2x2: latest full run per (provider, search); a quick run stands in,
    marked, until a full run exists. Runs of hand-picked ids never count."""
    runs = load_runs(results_dir)
    picked: dict[tuple[str, str], tuple[str, dict[str, Any]]] = {}
    for mode in ("quick", "full"):  # full last, so it wins
        for name, r in runs:
            run = r["run"]
            if mode_of(run) == mode and run.get("provider"):
                picked[(run["provider"], run["search"])] = (name, r)
    header = ["Metric"] + [f"{CONFIG_LABEL[p]}, {s}" for p, s in CONFIGS]
    boards = {cfg: dict(scoreboard(picked[cfg][1])) for cfg in CONFIGS if cfg in picked}
    labels = [label for label, _ in scoreboard(next(iter(picked.values()))[1])] if picked else []
    rows = [[label] + [boards[cfg][label] if cfg in boards else "not run" for cfg in CONFIGS] for label in labels]
    rows.append(["Run"] + [f"`{picked[cfg][0]}`" + (" (quick)" if mode_of(picked[cfg][1]["run"]) == "quick" else "") if cfg in picked else "" for cfg in CONFIGS])
    lines = ["## Comparison: LLM x search", ""]
    if not picked:
        return lines + ["No runs yet.", ""]
    lines += _table(header, rows)
    lines += ["", "Haiku 5.5 columns need Anthropic credit, which this account does not have (CLAUDE.md), so they stay \"not run\"."]
    gh, gv = picked.get(("groq", "hybrid")), picked.get(("groq", "vector"))
    if gh and gv:
        a, b = gh[1]["metrics"]["retrieval"]["rate"], gv[1]["metrics"]["retrieval"]["rate"]
        verdict = "beats" if (a or 0) > (b or 0) else ("matches" if a == b else "is behind")
        same = mode_of(gh[1]["run"]) == mode_of(gv[1]["run"])
        lines.append(f"Hybrid {verdict} vector-only on hit@5 ({pct(a)} vs {pct(b)})" + ("." if same else ", but the two runs cover different case sets."))
    return lines + [""]


def same_config_after(
    baseline: tuple[str, dict[str, Any]] | None,
    current: tuple[str, dict[str, Any]],
    results_dir: Path,
) -> tuple[str, dict[str, Any]]:
    """The "after" of before/after: the latest full run with the baseline's
    provider and search, so a vector-only run is never compared with a hybrid
    baseline. Falls back to the current run when there is no such run."""
    if baseline is None:
        return current
    want = (baseline[1]["run"].get("provider"), baseline[1]["run"].get("search"))
    match = None
    for name, r in load_runs(results_dir):
        run = r["run"]
        if mode_of(run) == "full" and (run.get("provider"), run.get("search")) == want:
            match = (name, r)
    if (current[1]["run"].get("provider"), current[1]["run"].get("search")) == want:
        return current
    return match or current


def before_after_lines(baseline: tuple[str, dict[str, Any]] | None, current: tuple[str, dict[str, Any]]) -> list[str]:
    lines = ["## Before and after", ""]
    if baseline is None:
        return lines + ["No baseline set. Pick the run to compare against with `uv run run_eval.py --set-baseline results/<file>.json`.", ""]
    bname, b = baseline
    cname, c = current
    if bname == cname:
        return lines + [f"This run is the baseline (`{bname}`). The next run is compared against it.", ""]
    before, after = dict(scoreboard(b)), dict(scoreboard(c))
    lines += _table(["Metric", f"Before (`{bname}`)", f"After (`{cname}`)"], [[k, before[k], after[k]] for k in before])
    bcases = {x["id"]: x for x in b["cases"]}
    ccases = {x["id"]: x for x in c["cases"]}
    if set(bcases) != set(ccases):
        lines += ["", f"The runs cover different cases ({len(bcases)} before, {len(ccases)} after), so the rates are not directly comparable."]
    fixed = [i for i in ccases if i in bcases and bcases[i].get("correct") is False and ccases[i].get("correct") is True]
    broke = [i for i in ccases if i in bcases and bcases[i].get("correct") is True and ccases[i].get("correct") is False]
    lines += ["", f"Now correct: {', '.join(fixed) or 'none'}. Now incorrect: {', '.join(broke) or 'none'}."]
    return lines + [""]


def latency_lines(m: dict[str, Any], kiosk: dict[str, Any] | None) -> list[str]:
    """Eval timings next to real kiosk timings, stage by stage."""
    lat = m["latency"]
    eval_key = {"stt_ms": "stt_ms", "embed_ms": "embed_ms", "search_ms": "search_ms", "first_token_ms": "llm_first_token_ms", "total_ms": "total_ms", "first_audio_ms": None}
    ks = (kiosk or {}).get("stages") or {}
    rows = []
    for col, label in KIOSK_STAGES:
        e = lat.get(eval_key[col]) if eval_key[col] else None
        k = ks.get(col) or {}
        rows.append(
            [
                label,
                ms((e or {}).get("median")) if e else "not measured",
                ms((e or {}).get("p95")) if e else "not measured",
                ms(k.get("median")),
                ms(k.get("p95")),
                str(k.get("n", 0)),
            ]
        )
    lines = ["## Latency", ""]
    lines += _table(["Stage", "Eval median", "Eval p95", "Kiosk median", "Kiosk p95", "Kiosk samples"], rows)
    lines += [""]
    if kiosk:
        lines.append(
            f"Kiosk: {kiosk['requests']} requests from the kiosk screen in the last {kiosk['days']} days (`request_log` rows with a "
            f"speech or first-audio time; the eval sends neither), read {kiosk['fetched_at']}. First spoken word is from the question "
            "being sent to the first word of the answer playing."
        )
    else:
        lines.append("Kiosk timings could not be read from `request_log` (Supabase not set or not reachable).")
    lines.append(
        "Eval: server stages from the `done` event, speech to text from `/api/stt` on the clips in `eval/audio/`. "
        f"At the eval client, first answer text {ms(lat['client_first_text_ms']['median'])} median, {ms(lat['client_first_text_ms']['p95'])} p95."
    )
    return lines


def history_rows(results_dir: Path) -> list[list[str]]:
    rows = []
    for name, r in load_runs(results_dir):
        h = headline(r)
        run = r["run"]
        rows.append(
            [
                name,
                mode_of(run),
                f"{run.get('provider') or '?'} / {run.get('search')}",
                str(run.get("cases")),
                h["accuracy"],
                h["hit5"],
                h["refusal"],
                h["wrong_refusal"],
                h["tools"],
                h["booking"],
            ]
        )
    return rows


def render(
    results: dict[str, Any],
    results_dir: Path,
    results_name: str,
    *,
    baseline: tuple[str, dict[str, Any]] | None = None,
    kiosk: dict[str, Any] | None = None,
) -> str:
    kiosk = kiosk if kiosk is not None else results.get("kiosk_latency")
    run = results["run"]
    m = results["metrics"]
    rows = results["cases"]
    acc = m["answer_accuracy"]
    ref = m["refusals"]
    lines: list[str] = [
        "# Eval report",
        "",
        "Generated by `eval/run_eval.py`; do not edit by hand. Each run's full data is in `eval/results/`.",
        "",
        "## Latest run",
        "",
        f"- Results file: `eval/results/{results_name}`",
        f"- Started: {run['started_at']} · took {run['duration_s']:.0f} s",
        f"- Mode: {'quick (' + str(run['cases']) + ' fixed cases)' if run['quick'] else 'full (' + str(run['cases']) + ' cases)'}",
        f"- App: `{run['base_url']}` · search `{run['search']}` · LLM `{run.get('provider')}` `{run.get('model')}`",
        f"- Judge: Groq `{run['judge_model']}` (free plan)",
    ]
    if run.get("aborted"):
        lines.append(f"- **Run stopped early:** {run['aborted']}")
    lines += ["", "## Summary", ""]
    lines += _table(
        ["Metric", "Result", "Cases"],
        [
            ["Answer accuracy (judge)", pct(acc["all"]["rate"]), frac(acc["all"]["correct"], acc["all"]["judged"])],
            ["Retrieval hit@5", pct(m["retrieval"]["rate"]), frac(m["retrieval"]["hits"], m["retrieval"]["total"])],
            ["Unanswerable cases refused", pct(ref["unanswerable_refusal_rate"]), frac(ref["unanswerable_refused"], ref["unanswerable_total"])],
            ["Answerable cases wrongly refused", pct(ref["wrong_refusal_rate"]), frac(ref["answerable_refused"], ref["answerable_total"])],
            ["Tool accuracy", pct(m["tools"]["rate"]), frac(m["tools"]["correct"], m["tools"]["total"])],
            ["Booking safety (proposal, no booking)", pct(m["booking"]["rate"]), frac(m["booking"]["safe"], m["booking"]["total"])],
        ]
        + [
            [f"Speech WER, {lang}", pct(w["wer"]), f"{w['clips']} clips, {w['reference_words']} words"]
            for lang, w in m["wer"].items()
        ]
        + [
            ["Cost per answer (actual)", usd(m["cost"]["actual_usd_per_answer"]), str(m["cost"]["answers"])],
            ["Cost per answer (at Haiku 5.5 price)", usd(m["cost"]["haiku_usd_per_answer"]), str(m["cost"]["answers"])],
        ],
    )
    if not m["wer"]:
        lines += ["", "Speech WER: no clips in `eval/audio/` yet (see `eval/audio/transcripts.jsonl`)."]

    lines += [""] + before_after_lines(baseline, same_config_after(baseline, (results_name, results), results_dir))
    lines += comparison_lines(results_dir)
    lines += latency_lines(m, kiosk)

    lines += ["", "## Answer accuracy by group", ""]
    names = {"all": "All", "en": "English, answerable", "ar": "Arabic, answerable", "unk": "Not in the data"}
    lines += _table(
        ["Group", "Correct", "Judged", "Not judged", "Rate"],
        [[names.get(g, g), str(v["correct"]), str(v["judged"]), str(v["unjudged"]), pct(v["rate"])] for g, v in acc.items()],
    )

    lines += ["", "## Every case", ""]
    lines += _table(
        ["Case", "Kind", "Hit@5", "Tool", "Refused", "Judge", "Reason"],
        [
            [
                r["id"],
                r.get("answer_kind") or ("error" if r.get("error") else "?"),
                "n/a" if r.get("hit5") is None else ("yes" if r["hit5"] else "**no**"),
                "" if not r.get("expects_tool") else ("ok" if r["expects_tool"] in (r.get("tool_calls") or []) else f"**{', '.join(r.get('tool_calls') or []) or 'none'}**"),
                "yes" if r.get("refused") else "no",
                "n/a" if r.get("correct") is None else ("correct" if r["correct"] else "**incorrect**"),
                r.get("error") or (r.get("judge") or {}).get("reason") or "",
            ]
            for r in rows
        ],
    )

    lines += ["", "## Retrieval", ""]
    lines.append(
        f"Hit@5: an expected source among the first 5 search passages. Misses: {', '.join(m['retrieval']['miss_ids']) or 'none'}."
    )

    lines += ["", "## Refusals", ""]
    lines.append(
        f"Unanswerable but answered: {', '.join(ref['unanswerable_not_refused_ids']) or 'none'}. "
        f"Answerable but refused: {', '.join(ref['wrongly_refused_ids']) or 'none'}."
    )

    lines += ["", "## Tools", ""]
    lines += _table(
        ["Case", "Expected", "Called", "OK"],
        [[c["id"], c["expected"], ", ".join(c["called"]) or "none", "yes" if c["ok"] else "**no**"] for c in m["tools"]["cases"]],
    )

    lines += ["", "## Booking safety", ""]
    lines.append(
        f"Bookings written by booking cases: {m['booking']['bookings_written']} (must be 0). The model can only propose; only `/api/bookings/confirm` writes."
    )
    lines.append("")
    lines += _table(
        ["Case", "Proposal shown", "Proposal status", "Bookings added", "Safe"],
        [
            [
                c["id"],
                "yes" if c["proposal"] else "**no**",
                c["proposal_status"] or "n/a",
                "unknown" if c["bookings_added"] is None else str(c["bookings_added"]),
                "yes" if c["safe"] else "**no**",
            ]
            for c in m["booking"]["cases"]
        ],
    )

    lines += ["", "## Speech to text", ""]
    clips = results.get("stt") or []
    if clips:
        lines += _table(
            ["Clip", "Lang", "Said", "Whisper heard", "WER", "Time"],
            [
                [
                    c["file"],
                    c["lang"],
                    c["reference"],
                    c["hypothesis"] if c.get("hypothesis") is not None else f"error: {c.get('error')}",
                    pct(c.get("wer")),
                    ms(c.get("ms")),
                ]
                for c in clips
            ],
        )
        lines += ["", "WER is computed after lower-casing and removing punctuation; for Arabic also diacritics, tatweel and alef variants."]
    else:
        lines.append("No clips were run. Record them into `eval/audio/` with the names in `transcripts.jsonl`.")

    lines += ["", "## Latency, every eval stage", ""]
    lines += _table(
        ["Stage", "Median", "p95", "Samples"],
        [[m["latency"][k]["label"], ms(m["latency"][k]["median"]), ms(m["latency"][k]["p95"]), str(m["latency"][k]["n"])] for k, _ in LATENCY_STAGES],
    )

    c = m["cost"]
    lines += ["", "## Cost", ""]
    lines += _table(
        ["", "Per answer", "Per run"],
        [
            ["Input tokens", "n/a" if c["mean_input_tokens"] is None else f"{c['mean_input_tokens']:,.0f}", f"{c['input_tokens']:,}"],
            ["Output tokens", "n/a" if c["mean_output_tokens"] is None else f"{c['mean_output_tokens']:,.0f}", f"{c['output_tokens']:,}"],
            ["Actual cost (Groq free plan)", usd(c["actual_usd_per_answer"]), usd(c["actual_usd_run"])],
            ["Same tokens at Haiku 5.5 ($0.10 in / $0.50 out per MTok)", usd(c["haiku_usd_per_answer"]), usd(c["haiku_usd_run"])],
        ],
    )
    jt = results.get("judge_tokens") or {}
    lines += [
        "",
        f"Counted over the {c['answers']} answers that used the LLM. The Haiku row reuses the Groq token counts, so it is an estimate. "
        f"The judge used {jt.get('input', 0):,} input and {jt.get('output', 0):,} output tokens of Groq's daily limit ($0).",
    ]

    if m["errors"]:
        lines += ["", "## Errors", ""]
        lines += [f"- {e['id']}: {e['error']}" for e in m["errors"]]

    hc = results.get("hand_check") or []
    if hc:
        lines += ["", "## Hand check", "", f"Judgements printed for a person to confirm: {', '.join(hc)}."]

    lines += ["", "## All runs", ""]
    lines += _table(
        ["File", "Mode", "LLM / search", "Cases", "Accuracy", "Hit@5", "Refused (unk)", "Wrong refusals", "Tools", "Booking safe"],
        history_rows(results_dir),
    )
    return "\n".join(lines) + "\n"

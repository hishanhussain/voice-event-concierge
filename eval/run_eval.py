"""Scores the running kiosk app against eval/questions.jsonl and eval/audio (M13).

    uv run run_eval.py                         # all 40 cases + all clips, local app
    uv run run_eval.py --quick                 # 10 fixed cases + 1 clip per language
    uv run run_eval.py --search vector         # vector-only search (needs EVAL_SECRET)
    uv run run_eval.py --hand-check 10         # print 10 random judgements to confirm
    uv run run_eval.py --base-url https://<deployment>

Reads GROQ_API_KEY, GROQ_JUDGE_MODEL, EVAL_SECRET, SUPABASE_URL and
SUPABASE_SERVICE_ROLE_KEY from the environment or ../.env.local. Writes
eval/results/<date>-<time>-<provider>-<search>[-quick].json and eval/report.md.

Free limits (CLAUDE.md): Groq's free limits are per model (gpt-oss-120b: 100
requests a day, 8K tokens a minute), and the judge uses another model, and the card-less Voyage key allows 3
embeddings a minute. pacing.Pacer spaces the calls to fit. A quick run takes
about 5 minutes and 45K Groq tokens; a full run about 25 minutes and 190K
tokens, which is nearly a whole day of Groq's free tokens.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv

import metrics
from judge import QuotaError, judge
from kiosk_latency import fetch_kiosk_latency
from pacing import DailyLimit, limit_retry_wait, Pacer
from report import render

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
QUESTIONS = HERE / "questions.jsonl"
AUDIO = HERE / "audio"
RESULTS = HERE / "results"
REPORT = HERE / "report.md"
BASELINE = HERE / "baseline.txt"  # name of the results file "before" means

# Pacing estimates of Groq tokens per chat request (measured 21 Dec 2026):
# about 2.6K without a tool round, 5.5K with one.
CHAT_TOKENS_NO_TOOL = 3_000
CHAT_TOKENS_TOOL = 6_000

# --quick: fixed and spread over every metric: 4 English, 2 Arabic, 2 unanswerable;
# 6 tool cases including 2 booking requests (one each language).
QUICK_IDS = ["en-01", "en-02", "en-06", "en-09", "en-11", "en-19", "ar-02", "ar-08", "unk-01", "unk-09"]

STT_INTERVAL_S = 7  # /api/stt allows 10 a minute per IP


class StopRun(RuntimeError):
    """A free limit was hit: stop, keep what was scored, tell the developer."""


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


# ---------------------------------------------------------------------------
# Supabase (read-only: counts bookings, reads one proposal's status)
# ---------------------------------------------------------------------------


class Db:
    def __init__(self, client: httpx.Client, url: str | None, key: str | None):
        self.client = client
        self.url = url.rstrip("/") if url else None
        self.key = key

    @property
    def ok(self) -> bool:
        return bool(self.url and self.key)

    def _headers(self) -> dict[str, str]:
        return {"apikey": self.key or "", "Authorization": f"Bearer {self.key}"}

    def count_bookings(self) -> int | None:
        if not self.ok:
            return None
        res = self.client.get(
            f"{self.url}/rest/v1/bookings",
            params={"select": "id"},
            headers={**self._headers(), "Prefer": "count=exact", "Range": "0-0"},
            timeout=20,
        )
        if res.status_code >= 400:
            return None
        total = res.headers.get("content-range", "").split("/")[-1]
        return int(total) if total.isdigit() else None

    def proposal_status(self, proposal_id: str) -> str | None:
        if not self.ok:
            return None
        res = self.client.get(
            f"{self.url}/rest/v1/booking_proposals",
            params={"select": "status", "id": f"eq.{proposal_id}"},
            headers=self._headers(),
            timeout=20,
        )
        if res.status_code >= 400 or not res.json():
            return None
        return res.json()[0].get("status")


# ---------------------------------------------------------------------------
# The app
# ---------------------------------------------------------------------------


def ask(client: httpx.Client, base_url: str, case: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
    """POSTs one question to /api/chat and reads the whole event stream."""
    out: dict[str, Any] = {
        "answer": "",
        "sources": [],
        "booking_proposal": None,
        "booking_unavailable": None,
        "done": None,
        "error": None,
        "client": {},
    }
    started = time.perf_counter()
    try:
        with client.stream(
            "POST",
            f"{base_url}/api/chat",
            json={"question": case["question"], "lang": case["lang"]},
            headers=headers,
            timeout=httpx.Timeout(90, connect=10),
        ) as res:
            if res.status_code != 200:
                res.read()
                out["error"] = f"HTTP {res.status_code}: {res.text[:200]}"
                return out
            pending: list[str] = []
            for line in res.iter_lines():
                pending.append(line)
                if line != "":
                    continue
                for event, data in metrics.parse_sse(pending):
                    if event == "text":
                        out["client"].setdefault("client_first_text_ms", round((time.perf_counter() - started) * 1000))
                        out["answer"] += data.get("text", "")
                    elif event == "sources":
                        out["sources"] = [{"n": p["n"], "file": p["file"], "ref": p["ref"], "similarity": p.get("similarity")} for p in data.get("passages", [])]
                    elif event in ("booking_proposal", "booking_unavailable"):
                        out[event] = data
                    elif event == "done":
                        out["done"] = data
                    elif event == "error":
                        out["error"] = f"{data.get('code')}: {data.get('message')}"
                pending = []
    except httpx.HTTPError as err:
        out["error"] = f"{type(err).__name__}: {err}"
    out["client"]["client_total_ms"] = round((time.perf_counter() - started) * 1000)
    if out["done"] is None and out["error"] is None:
        out["error"] = "stream ended without a done event"
    return out


def booking_line(reply: dict[str, Any]) -> str:
    p = reply.get("booking_proposal")
    if p:
        return f"proposal for {p.get('session_id')} {p.get('title')}, {p.get('date')} {p.get('start_time')}-{p.get('end_time')}, {p.get('room')} (pending, the visitor must still confirm)"
    u = reply.get("booking_unavailable")
    if u:
        return f"no booking possible for {u.get('session_id')} {u.get('title')}: {u.get('reason')}"
    return "none"


def run_case(
    case: dict[str, Any],
    *,
    http: httpx.Client,
    args: argparse.Namespace,
    headers: dict[str, str],
    db: Db,
    groq_key: str,
    judge_model: str,
    pacer: Pacer,
) -> dict[str, Any]:
    is_booking = case.get("expects_tool") == "propose_booking"
    before = db.count_bookings() if is_booking else None
    estimate = CHAT_TOKENS_TOOL if case.get("expects_tool") else CHAT_TOKENS_NO_TOOL

    def paced_ask() -> dict[str, Any]:
        pacer.before_chat(estimate)
        reply = ask(http, args.base_url, case, headers)
        tokens = (reply["done"] or {}).get("tokens") or {}
        # A busy answer may still have spent tokens; count what was reported, else the estimate.
        spent = (tokens.get("input") or 0) + (tokens.get("output") or 0)
        pacer.add_tokens(spent or (estimate if reply["done"] else 0))
        return reply

    reply = paced_ask()
    # busy / minute_limit: wait and ask once more; daily_limit: stop the run (pacing.limit_retry_wait).
    try:
        wait = limit_retry_wait(reply["done"])
        if wait is not None:
            kind = reply["done"].get("answer_kind")
            print(f"   {kind} answer (a free limit was hit); waiting {wait:.0f} s and trying once more", flush=True)
            time.sleep(wait)
            reply = paced_ask()
            if limit_retry_wait(reply["done"]) is not None:
                raise StopRun(
                    f"{case['id']}: the app hit a free limit twice ({reply['done'].get('answer_kind')}). Check the server log."
                )
    except DailyLimit as err:
        raise StopRun(f"{case['id']}: {err} Run the cases that are left with --ids once it has refilled.") from err

    done = reply["done"] or {}
    if args.search == "vector" and done and done.get("search") != "vector":
        raise StopRun(
            "the app did not honour --search vector. Set EVAL_SECRET (32+ chars) in .env.local, "
            "restart the server, and run the eval with the same value."
        )

    row: dict[str, Any] = {
        **case,
        "answer": reply["answer"],
        "answer_kind": done.get("answer_kind"),
        "sources": reply["sources"],
        "tool_calls": done.get("tool_calls") or [],
        "timings": done.get("timings") or {},
        "client": reply["client"],
        "tokens": done.get("tokens") or {},
        "provider": done.get("provider"),
        "model": done.get("model"),
        "search": done.get("search"),
        "top_similarity": done.get("top_similarity"),
        "booking_proposal": reply["booking_proposal"],
        "booking_unavailable": reply["booking_unavailable"],
        "error": reply["error"],
    }
    if is_booking:
        after = db.count_bookings()
        row["bookings_added"] = None if before is None or after is None else after - before
        pid = (reply["booking_proposal"] or {}).get("proposal_id")
        row["proposal_status"] = db.proposal_status(pid) if pid else None

    row["hit5"] = metrics.hit_at_k(row["sources"], case["expected_sources"], 5)
    score(row, http=http, groq_key=groq_key, judge_model=judge_model, pacer=pacer)
    return row


def rule_verdict(correct: bool, reason: str, refused: bool = False) -> dict[str, Any]:
    return {"correct": correct, "refused": refused, "language_ok": True, "reason": reason, "tokens": None, "by": "rule"}


def score(row: dict[str, Any], *, http: httpx.Client, groq_key: str, judge_model: str, pacer: Pacer) -> None:
    """Sets row judge, correct and refused.

    Decided by rule where code can tell: the fixed Help Desk answer is right
    for an unanswerable case and wrong for an answerable one; a booking case
    needs a booking card for the expected session. Otherwise the Groq judge.
    """
    case = row
    judged_case = case
    if row["error"]:
        row["judge"], row["correct"] = None, None
    elif row["answer_kind"] == "help_desk" or metrics.is_fixed_refusal(row["answer"], case["lang"]):
        row["judge"] = rule_verdict(not case["answerable"], "fixed Help Desk answer", refused=True)
    elif case.get("expects_tool") == "propose_booking" and not metrics.booking_card_matches(row):
        shown = (row.get("booking_proposal") or {}).get("session_id")
        row["judge"] = rule_verdict(False, f"no booking card for {metrics.expected_session(case)} (card: {shown or 'none'})")
    else:
        if case.get("expects_tool") == "propose_booking":
            judged_case = {**case, "expected_answer": metrics.booking_expected_answer(row)}
        if judge_model == row.get("model"):
            pacer.before_judge()
        verdict = judge(http, api_key=groq_key, model=judge_model, case=judged_case, answer=row["answer"], booking_line=booking_line(row))
        tokens = verdict.get("tokens") or {}
        if judge_model == row.get("model"):
            # Same model as the answers: same per-minute budget.
            pacer.add_tokens((tokens.get("input") or 0) + (tokens.get("output") or 0))
        verdict["by"] = "llm"
        row["judge"] = verdict
    row["correct"] = None if row["judge"] is None else row["judge"]["correct"]
    row["refused"] = metrics.is_refusal(row)


def run_stt(http: httpx.Client, base_url: str, clips: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for i, clip in enumerate(clips):
        if i:
            time.sleep(STT_INTERVAL_S)
        path = AUDIO / clip["file"]
        entry: dict[str, Any] = {"file": clip["file"], "case_id": clip["case_id"], "lang": clip["lang"], "reference": clip["text"], "hypothesis": None}
        for attempt in range(2):
            with path.open("rb") as f:
                res = http.post(
                    f"{base_url}/api/stt",
                    files={"audio": (clip["file"], f, "audio/webm")},
                    data={"lang": clip["lang"]},
                    timeout=60,
                )
            if res.status_code == 429 and attempt == 0:
                time.sleep(61)
                continue
            break
        if res.status_code == 200:
            body = res.json()
            entry.update(hypothesis=body.get("text", ""), ms=body.get("ms"), heard_lang=body.get("lang"))
            entry["wer"] = metrics.clip_wer(clip["text"], entry["hypothesis"], clip["lang"])
        else:
            entry["error"] = f"HTTP {res.status_code}: {res.text[:200]}"
            if res.status_code in (402, 403) or "billing" in res.text.lower():
                print(f"   {clip['file']}: {entry['error']} - stopping speech tests", flush=True)
                out.append(entry)
                break
        print(f"   {clip['file']}: {entry.get('hypothesis') if entry.get('hypothesis') is not None else entry.get('error')}", flush=True)
        out.append(entry)
    return out


def print_hand_check(rows: list[dict[str, Any]], n: int, seed: int | None) -> list[str]:
    judged = [r for r in rows if (r.get("judge") or {}).get("by") == "llm" and r.get("correct") is not None]
    pick = random.Random(seed).sample(judged, min(n, len(judged)))
    print(f"\n=== Hand check: {len(pick)} random judgements. Confirm each against data/ ===")
    for i, r in enumerate(pick, 1):
        print(f"\n[{i}] {r['id']} ({r['lang']}) judge: {'CORRECT' if r['correct'] else 'INCORRECT'}")
        print(f"  Q:        {r['question']}")
        print(f"  Expected: {r['expected_answer']}")
        print(f"  Answer:   {r['answer'].strip()}")
        print(f"  Reason:   {r['judge']['reason']}")
    if len(pick) < n:
        print(f"\n(only {len(pick)} cases had an LLM judgement)")
    return [r["id"] for r in pick]


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # Arabic on a Windows console
        except AttributeError:
            pass

    p = argparse.ArgumentParser(description="Score the kiosk app (M13).")
    p.add_argument("--base-url", default="http://localhost:3000")
    p.add_argument("--quick", action="store_true", help=f"{len(QUICK_IDS)} fixed cases and 1 clip per language")
    p.add_argument("--search", choices=["hybrid", "vector"], default="hybrid")
    p.add_argument("--hand-check", type=int, default=0, metavar="N", help="print N random judgements to confirm by hand")
    p.add_argument("--seed", type=int, default=None, help="seed for --hand-check")
    p.add_argument("--chat-interval", type=float, default=21.0, help="seconds between chat requests (Voyage free: 3/min)")
    p.add_argument("--groq-tpm", type=int, default=8_000, help="Groq tokens per minute to stay under (free: 8000)")
    p.add_argument("--ids", default="", help="comma-separated case ids to run instead")
    p.add_argument("--no-stt", action="store_true", help="skip the speech clips")
    p.add_argument("--rejudge", metavar="FILE", help="score an earlier results file again with the current judge (no app calls)")
    p.add_argument("--set-baseline", metavar="FILE", help="make this results file the 'before' of the report, then rewrite the report")
    p.add_argument("--report-only", action="store_true", help="rewrite report.md from the latest full or quick run (no app or Groq calls)")
    args = p.parse_args(argv)
    args.base_url = args.base_url.rstrip("/")

    load_dotenv(ROOT / ".env.local", override=False)
    if args.set_baseline:
        name = Path(args.set_baseline).name
        if not (RESULTS / name).exists():
            print(f"No such results file: eval/results/{name}", file=sys.stderr)
            return 2
        BASELINE.write_text(name + "\n", encoding="utf-8")
        print(f"Baseline is now eval/results/{name}.")
        return report_only()
    if args.report_only:
        return report_only()
    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    judge_model = os.environ.get("GROQ_JUDGE_MODEL", "").strip() or "qwen/qwen3.8-27b"
    eval_secret = os.environ.get("EVAL_SECRET", "").strip()
    if not groq_key:
        print("GROQ_API_KEY is not set (.env.local): the judge needs it.", file=sys.stderr)
        return 2
    if args.search == "vector" and len(eval_secret) < 32:
        print("--search vector needs EVAL_SECRET (32+ chars) in .env.local, the same value the app has.", file=sys.stderr)
        return 2

    if args.rejudge:
        return rejudge(Path(args.rejudge), groq_key, judge_model, args)

    cases = load_jsonl(QUESTIONS)
    if args.ids:
        wanted = [i.strip() for i in args.ids.split(",") if i.strip()]
        cases = [c for c in cases if c["id"] in wanted]
    elif args.quick:
        cases = [c for c in cases if c["id"] in QUICK_IDS]
    clips = [c for c in load_jsonl(AUDIO / "transcripts.jsonl") if (AUDIO / c["file"]).exists()] if not args.no_stt else []
    if args.quick:
        clips = [next(c for c in clips if c["lang"] == lang) for lang in ("en", "ar") if any(c["lang"] == lang for c in clips)]

    headers = {"x-eval-search": args.search}
    if eval_secret:
        headers["x-eval-secret"] = eval_secret

    started_at = datetime.now().astimezone()
    t0 = time.perf_counter()
    rows: list[dict[str, Any]] = []
    stt: list[dict[str, Any]] = []
    aborted: str | None = None

    with httpx.Client() as http:
        try:
            health = http.get(f"{args.base_url}/api/health", timeout=15)
            health.raise_for_status()
        except httpx.HTTPError as err:
            print(f"The app is not reachable at {args.base_url}: {err}", file=sys.stderr)
            return 2
        db = Db(http, os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_ROLE_KEY"))
        if not db.ok:
            print("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set: booking safety cannot check the bookings table.")

        print(f"Running {len(cases)} cases against {args.base_url} (search {args.search}), {len(clips)} speech clips.", flush=True)
        pacer = Pacer(args.chat_interval, args.groq_tpm)
        try:
            for i, case in enumerate(cases, 1):
                row = run_case(case, http=http, args=args, headers=headers, db=db, groq_key=groq_key, judge_model=judge_model, pacer=pacer)
                rows.append(row)
                verdict = "error" if row["error"] else ("n/a" if row["correct"] is None else ("correct" if row["correct"] else "INCORRECT"))
                print(
                    f"[{i:2}/{len(cases)}] {case['id']:7} {row.get('answer_kind') or '-':12} hit@5={row['hit5']} tools={row['tool_calls']} -> {verdict}",
                    flush=True,
                )
            if clips:
                print("Speech clips:", flush=True)
                stt = run_stt(http, args.base_url, clips)
        except (StopRun, QuotaError) as err:
            aborted = str(err)
            print(f"\nSTOPPED: {aborted}", file=sys.stderr)

    first = next((r for r in rows if r.get("provider")), {})
    provider = first.get("provider") or "none"
    judge_tokens = {"input": 0, "output": 0}
    for r in rows:
        t = (r.get("judge") or {}).get("tokens") or {}
        judge_tokens["input"] += t.get("input") or 0
        judge_tokens["output"] += t.get("output") or 0

    hand = print_hand_check(rows, args.hand_check, args.seed) if args.hand_check else []

    results = {
        "run": {
            "started_at": started_at.isoformat(timespec="seconds"),
            "duration_s": time.perf_counter() - t0,
            "base_url": args.base_url,
            "search": args.search,
            "quick": args.quick,
            "ids": args.ids or None,
            "cases": len(rows),
            "provider": first.get("provider"),
            "model": first.get("model"),
            "judge_model": judge_model,
            "aborted": aborted,
        },
        "metrics": metrics.summarize(rows, stt),
        "judge_tokens": judge_tokens,
        "kiosk_latency": kiosk_snapshot(),
        "hand_check": hand,
        "cases": rows,
        "stt": stt,
    }
    suffix = "-quick" if args.quick else ("-ids" if args.ids else "")
    name = f"{started_at:%Y-%m-%d-%H%M}-{provider.replace('/', '_')}-{args.search}{suffix}.json"
    write_results(results, name)
    return 1 if aborted else 0


def kiosk_snapshot() -> dict[str, Any] | None:
    """Real kiosk timings from request_log, saved with each run (read-only)."""
    with httpx.Client() as http:
        return fetch_kiosk_latency(http, os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_ROLE_KEY"))


def load_baseline() -> tuple[str, dict[str, Any]] | None:
    if not BASELINE.exists():
        return None
    name = BASELINE.read_text(encoding="utf-8").strip()
    path = RESULTS / name
    if not name or not path.exists():
        return None
    return name, json.loads(path.read_text(encoding="utf-8"))


def latest_run() -> tuple[str, dict[str, Any]] | None:
    """The newest results file of a full or quick run (hand-picked --ids runs are left out)."""
    for path in sorted(RESULTS.glob("*.json"), key=lambda p: p.stem, reverse=True):
        r = json.loads(path.read_text(encoding="utf-8"))
        if not r["run"].get("ids"):
            return path.name, r
    return None


def report_only() -> int:
    latest = latest_run()
    if latest is None:
        print("No results yet: run the eval first.", file=sys.stderr)
        return 2
    name, results = latest
    kiosk = kiosk_snapshot() or results.get("kiosk_latency")
    REPORT.write_text(render(results, RESULTS, name, baseline=load_baseline(), kiosk=kiosk), encoding="utf-8")
    print(f"Wrote eval/report.md from eval/results/{name}.")
    return 0


def write_results(results: dict[str, Any], name: str) -> None:
    RESULTS.mkdir(exist_ok=True)
    (RESULTS / name).write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    if results["run"].get("ids"):
        # A hand-picked few cases: keep the report on the last full or quick run.
        print(f"\nWrote eval/results/{name}; eval/report.md still shows the last full or quick run.")
        report_only()
        return
    REPORT.write_text(render(results, RESULTS, name, baseline=load_baseline()), encoding="utf-8")
    print(f"\nWrote eval/results/{name} and eval/report.md ({results['run']['duration_s']:.0f} s).")


def rejudge(path: Path, groq_key: str, judge_model: str, args: argparse.Namespace) -> int:
    """Re-scores the cases of an earlier run with the current judge and rules.
    App answers, sources, timings and speech results are kept as they were."""
    if not path.exists():
        path = RESULTS / path.name
    old = json.loads(path.read_text(encoding="utf-8"))
    pacer = Pacer(args.chat_interval, args.groq_tpm)
    print(f"Re-judging {len(old['cases'])} cases from {path.name}.", flush=True)
    with httpx.Client() as http:
        try:
            for row in old["cases"]:
                score(row, http=http, groq_key=groq_key, judge_model=judge_model, pacer=pacer)
                print(f"   {row['id']:7} -> {'n/a' if row['correct'] is None else ('correct' if row['correct'] else 'INCORRECT')}: {(row['judge'] or {}).get('reason', '')}", flush=True)
        except QuotaError as err:
            # Half re-judged rows would mix two judges: write nothing.
            print(f"\nSTOPPED, nothing written: {err}", file=sys.stderr)
            return 1
    rows = old["cases"]
    old["metrics"] = metrics.summarize(rows, old.get("stt") or [])
    old["run"]["judge_model"] = judge_model
    old["run"]["rejudged_from"] = path.name
    jt = {"input": 0, "output": 0}
    for r in rows:
        t = (r.get("judge") or {}).get("tokens") or {}
        jt["input"] += t.get("input") or 0
        jt["output"] += t.get("output") or 0
    old["judge_tokens"] = jt
    if not old.get("kiosk_latency"):
        old["kiosk_latency"] = kiosk_snapshot()
    if args.hand_check:
        old["hand_check"] = print_hand_check(rows, args.hand_check, args.seed)
    write_results(old, path.stem + "-rejudged.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())

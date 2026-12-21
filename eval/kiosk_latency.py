"""Latency from real kiosk use, read from request_log (M14).

The eval talks to /api/chat directly, so it cannot see the first spoken word
(the kiosk reports it to /api/log as first_audio_ms) and sends no stt_ms. Rows
that carry either one came from the kiosk screen, so their stages are a real
visitor's timings. Read-only, no Groq quota.
"""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

from metrics import percentile

# (request_log column, label). Order follows the request.
KIOSK_STAGES = [
    ("stt_ms", "Speech to text"),
    ("embed_ms", "Embedding"),
    ("search_ms", "Search"),
    ("first_token_ms", "LLM first token"),
    ("total_ms", "Total, server"),
    ("first_audio_ms", "First spoken word"),
]

COLUMNS = ",".join(["created_at", "answer_kind"] + [c for c, _ in KIOSK_STAGES])


def is_kiosk_row(row: dict[str, Any]) -> bool:
    """Only the kiosk screen sends stt_ms (voice) or first_audio_ms (spoken answer)."""
    return row.get("stt_ms") is not None or row.get("first_audio_ms") is not None


def summarize_kiosk(rows: list[dict[str, Any]], *, days: int, fetched_at: str) -> dict[str, Any]:
    kiosk = [r for r in rows if is_kiosk_row(r)]
    stages = {}
    for col, label in KIOSK_STAGES:
        values = [float(r[col]) for r in kiosk if r.get(col) is not None]
        stages[col] = {
            "label": label,
            "n": len(values),
            "median": percentile(values, 50),
            "p95": percentile(values, 95),
        }
    return {"days": days, "fetched_at": fetched_at, "requests": len(kiosk), "stages": stages}


def fetch_kiosk_latency(client: httpx.Client, url: str | None, key: str | None, days: int = 30) -> dict[str, Any] | None:
    """Kiosk rows of the last `days` days, summarized. None if Supabase is not set
    or cannot be reached (three tries: this machine's DNS drops out at times)."""
    if not url or not key:
        return None
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    params = {
        "select": COLUMNS,
        "created_at": f"gte.{since}",
        "or": "(stt_ms.not.is.null,first_audio_ms.not.is.null)",
        "order": "created_at.desc",
        "limit": "5000",
    }
    headers = {"apikey": key, "Authorization": f"Bearer {key}"}
    for attempt in range(3):
        try:
            res = client.get(f"{url.rstrip('/')}/rest/v1/request_log", params=params, headers=headers, timeout=30)
            if res.status_code >= 400:
                return None
            fetched = datetime.now().astimezone().isoformat(timespec="seconds")
            return summarize_kiosk(res.json(), days=days, fetched_at=fetched)
        except httpx.HTTPError:
            if attempt == 2:
                return None
            time.sleep(5)
    return None

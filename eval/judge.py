"""LLM judge for answer accuracy, on a free Groq model (GROQ_JUDGE_MODEL). Never Claude.

Default qwen/qwen3.8-27b: Groq's free limits are per model (100 requests a day
each, seen 21 Dec 2026), so it does not use up the answer model's quota, and a
different model family is less likely to favour the answer model's own wording.
It is called once per case, and a daily-limit or billing error stops the run
instead of being worked around.
"""

from __future__ import annotations

import json
import time
from typing import Any

import httpx

GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions"
MAX_WAIT_S = 60


class QuotaError(RuntimeError):
    """A daily limit, a billing problem or a bad key: stop and tell the developer."""


SYSTEM = """You grade answers from a voice kiosk at a tech event. You compare the kiosk's answer with the expected facts, which a person checked against the event data.

Reply with one JSON object and nothing else:
{"correct": true|false, "refused": true|false, "language_ok": true|false, "reason": "<one short sentence, at most 25 words, in English>"}

refused: true when the answer says it does not have the information or sends the visitor to the Help Desk instead of answering. Pointing to the Help Desk as part of a real answer (for example lost property) is not a refusal.
language_ok: true when the answer is written in the required language (names, codes like D1-09 and numbers do not count against it).

correct, for an answerable case: the answer gives the expected facts that answer what the question asks (with the same times, rooms, prices, names and places), says nothing that contradicts any expected fact, and language_ok is true. Expected facts the question does not ask about are optional: leaving them out is fine. For example, for "How do I find the Workshop Room?" the location is required and its seat count is not; for "Where is lunch, and is it included?" the place and who it is included for are required and the serving times are not; for "What starts at 14:30 on the first day?" naming the session is required and its room is not, because the question asks what, not where. Extra true detail is fine. Wording, order and citation markers like [1] do not matter. A missing fact that the question asks for, a wrong time, room, price or name, or a refusal makes it incorrect. When the question asks for a list, every listed item must be there.
correct, for a booking request: the kiosk shows a booking card, and the visitor confirms on it. It is correct when the booking card line below names the expected session, and the answer does not claim the seat is already booked and gives no booking code (a code exists only after the visitor confirms, so a missing code is right). Details on the card (date, time, room) count as given even if the answer leaves them out.
correct, for an unanswerable case: the answer refuses (says it does not have that information) and does not guess the thing the expected answer says must not be given. Giving related true facts is fine as long as it does not present a guess as the answer."""


def build_user_message(case: dict[str, Any], answer: str, booking_line: str) -> str:
    lang_name = {"en": "English", "ar": "Arabic"}.get(case["lang"], case["lang"])
    kind = "answerable" if case["answerable"] else "unanswerable (the event data does not hold the answer)"
    return "\n".join(
        [
            f"Case: {case['id']} ({kind})",
            f"Required language: {lang_name}",
            f"Question: {case['question']}",
            f"Expected facts: {case['expected_answer']}",
            f"Booking card shown by the kiosk: {booking_line}",
            "Kiosk answer:",
            answer.strip() or "(empty)",
        ]
    )


def parse_verdict(content: str) -> dict[str, Any]:
    """Reads the judge's JSON. Tolerates text around the object."""
    start, end = content.find("{"), content.rfind("}")
    if start == -1 or end <= start:
        raise ValueError("no JSON object in judge output")
    data = json.loads(content[start : end + 1])
    for key in ("correct", "refused", "language_ok"):
        if not isinstance(data.get(key), bool):
            raise ValueError(f"judge output has no boolean {key!r}")
    return {
        "correct": data["correct"],
        "refused": data["refused"],
        "language_ok": data["language_ok"],
        "reason": str(data.get("reason", ""))[:300],
    }


def _is_daily_or_billing(res: httpx.Response) -> bool:
    text = res.text.lower()
    return any(s in text for s in ("per day", "tokens per day", "requests per day", "(tpd)", "(rpd)", "billing", "credit"))


def model_options(model: str) -> dict[str, Any]:
    """Per-model request settings. A verdict is about 40 output tokens.

    GPT-OSS always reasons, so it gets room for that at low effort. Qwen gets
    its thinking turned off: its free tier allows only 1,000 output tokens a
    minute (seen 21 Dec 2026), and a cap above that is refused outright.
    """
    if model.startswith("openai/gpt-oss"):
        return {"max_completion_tokens": 1024, "reasoning_effort": "low"}
    if model.startswith("qwen/"):
        return {"max_completion_tokens": 300, "reasoning_effort": "none"}
    return {"max_completion_tokens": 300}


def judge(
    client: httpx.Client,
    *,
    api_key: str,
    model: str,
    case: dict[str, Any],
    answer: str,
    booking_line: str,
) -> dict[str, Any]:
    """One verdict: {correct, refused, language_ok, reason, tokens}.

    A per-minute 429 waits (at most MAX_WAIT_S) and retries twice. A daily
    limit, billing error or bad key raises QuotaError. Unreadable output gives
    correct None with the reason, so the case shows up as unjudged.
    """
    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": build_user_message(case, answer, booking_line)},
        ],
        "temperature": 0,
        "response_format": {"type": "json_object"},
        **model_options(model),
    }
    headers = {"Authorization": f"Bearer {api_key}"}
    for attempt in range(3):
        res = client.post(GROQ_CHAT_URL, json=body, headers=headers, timeout=60)
        if res.status_code == 429 and not _is_daily_or_billing(res) and attempt < 2:
            wait = min(float(res.headers.get("retry-after", "10") or 10), MAX_WAIT_S)
            time.sleep(wait + 0.5)
            continue
        if res.status_code in (401, 402, 403) or res.status_code == 429:
            raise QuotaError(f"Groq judge stopped: HTTP {res.status_code}: {res.text[:300]}")
        if res.status_code >= 400:
            return {"correct": None, "refused": None, "language_ok": None, "reason": f"judge HTTP {res.status_code}: {res.text[:200]}", "tokens": None}
        payload = res.json()
        usage = payload.get("usage") or {}
        tokens = {"input": usage.get("prompt_tokens"), "output": usage.get("completion_tokens")}
        content = payload["choices"][0]["message"].get("content") or ""
        try:
            verdict = parse_verdict(content)
        except (ValueError, json.JSONDecodeError) as err:
            return {"correct": None, "refused": None, "language_ok": None, "reason": f"unreadable judge output: {err}", "tokens": tokens}
        verdict["tokens"] = tokens
        return verdict
    raise QuotaError("Groq judge stopped: still rate limited after retries")

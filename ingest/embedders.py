"""Document embeddings for ingest: Voyage voyage-4 or Cloudflare Workers AI bge-m3.

Both return 1024-dim vectors. Never mix them in one table: re-run ingest with
--reset after switching provider.

Retries: 429 and 5xx are retried with exponential backoff (Retry-After is
honoured). Billing or quota errors are never retried or worked around (the
no-spend rule in CLAUDE.md): they raise BillingError and ingest stops.
"""

from __future__ import annotations

import random
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Protocol

import httpx

EMBED_DIM = 1024

VOYAGE_URL = "https://api.voyageai.com/v1/embeddings"
# Keys created in MongoDB Atlas ("al-...") only work on the Atlas host; same body and response.
ATLAS_VOYAGE_URL = "https://ai.mongodb.com/v1/embeddings"


def voyage_url_for(api_key: str) -> str:
    return ATLAS_VOYAGE_URL if api_key.startswith("al-") else VOYAGE_URL
CLOUDFLARE_MODEL = "@cf/baai/bge-m3"

# A plan-level or account-level refusal, not a burst limit: stop, tell the developer.
BILLING_STATUS = {402}
# 401/403 bodies that mean "pay first".
BILLING_WORDS = ("billing", "payment", "insufficient", "credit", "quota")
# 429 bodies that mean the free allowance is used up (as opposed to "slow down").
# Voyage's card-less 429 ("reduced rate limits of 3 RPM and 10K TPM ... add a payment
# method in the billing page") is only a rate limit, so any 429 saying "rate limit" is retried.
QUOTA_WORDS = ("allocation", "neurons", "exhausted", "quota exceeded", "insufficient", "free tokens")


class EmbedError(RuntimeError):
    pass


class BillingError(EmbedError):
    """The provider refused for billing or quota reasons. Do not retry; do not switch silently."""


@dataclass
class EmbedResult:
    vectors: list[list[float]]
    tokens: int  # as reported by the provider, else estimated
    tokens_estimated: bool


class Embedder(Protocol):
    name: str
    model: str

    def embed_documents(self, texts: Sequence[str]) -> EmbedResult: ...


def _is_billing_error(resp: httpx.Response) -> bool:
    if resp.status_code in BILLING_STATUS:
        return True
    body = resp.text.lower()
    if resp.status_code in (401, 403):
        return any(word in body for word in BILLING_WORDS)
    if resp.status_code == 429:
        if "rate limit" in body:  # "slow down", even when it mentions billing or a payment method
            return False
        return any(word in body for word in QUOTA_WORDS)
    return False


@dataclass
class RetryPolicy:
    max_attempts: int = 8  # 2+4+8+16+32+60+60 s: rides out a per-minute window
    base_delay: float = 2.0
    max_delay: float = 60.0
    sleep: Callable[[float], None] = field(default=time.sleep)

    def delay(self, attempt: int, resp: httpx.Response | None) -> float:
        if resp is not None:
            retry_after = resp.headers.get("retry-after")
            if retry_after:
                try:
                    return min(self.max_delay, float(retry_after))
                except ValueError:
                    pass
        backoff = self.base_delay * (2 ** (attempt - 1))
        return min(self.max_delay, backoff) * random.uniform(0.8, 1.2)


def post_with_backoff(
    client: httpx.Client,
    url: str,
    *,
    json: dict,
    headers: dict[str, str],
    policy: RetryPolicy,
    label: str,
) -> httpx.Response:
    """POST, retrying 429, 5xx and network errors. Raises BillingError without retrying."""
    for attempt in range(1, policy.max_attempts + 1):
        resp: httpx.Response | None = None
        try:
            resp = client.post(url, json=json, headers=headers)
        except httpx.TransportError as exc:
            if attempt == policy.max_attempts:
                raise EmbedError(f"{label}: network error after {attempt} attempts: {exc}") from exc
        else:
            if resp.is_success:
                return resp
            if _is_billing_error(resp):
                raise BillingError(
                    f"{label} refused the request for billing or quota reasons "
                    f"(HTTP {resp.status_code}): {resp.text[:300]}\n"
                    "Stopping. Check the account's free allowance; do not add a card."
                )
            retryable = resp.status_code == 429 or resp.status_code >= 500
            if not retryable or attempt == policy.max_attempts:
                raise EmbedError(f"{label}: HTTP {resp.status_code}: {resp.text[:300]}")
        wait = policy.delay(attempt, resp)
        status = resp.status_code if resp is not None else "network error"
        print(f"  {label}: {status}, retry {attempt}/{policy.max_attempts - 1} in {wait:.1f}s")
        policy.sleep(wait)
    raise AssertionError("unreachable")


def _check_dims(vectors: list[list[float]], label: str) -> None:
    bad = {len(v) for v in vectors if len(v) != EMBED_DIM}
    if bad:
        raise EmbedError(f"{label} returned vectors of size {sorted(bad)}, expected {EMBED_DIM}")


def _batches(texts: Sequence[str], max_items: int, max_tokens: int) -> list[list[str]]:
    from chunkers import estimate_tokens

    out: list[list[str]] = [[]]
    budget = 0
    for text in texts:
        t = estimate_tokens(text)
        if out[-1] and (len(out[-1]) >= max_items or budget + t > max_tokens):
            out.append([])
            budget = 0
        out[-1].append(text)
        budget += t
    return [b for b in out if b]


class VoyageEmbedder:
    """voyage-4 with input_type="document". The query side (M4) uses input_type="query"."""

    name = "voyage"

    # Without a card, Voyage accounts get low rate limits (a few requests and about
    # 10K tokens a minute), so batches stay well under that and 429s back off.
    MAX_BATCH_ITEMS = 128
    MAX_BATCH_TOKENS = 8_000

    def __init__(self, api_key: str, model: str = "voyage-4", *, client: httpx.Client | None = None,
                 policy: RetryPolicy | None = None) -> None:
        if not api_key:
            raise EmbedError("VOYAGE_API_KEY is not set")
        self.model = model
        self._url = voyage_url_for(api_key)
        self._headers = {"Authorization": f"Bearer {api_key}"}
        self._client = client or httpx.Client(timeout=60)
        self._policy = policy or RetryPolicy()

    def embed_documents(self, texts: Sequence[str]) -> EmbedResult:
        vectors: list[list[float]] = []
        tokens = 0
        for batch in _batches(texts, self.MAX_BATCH_ITEMS, self.MAX_BATCH_TOKENS):
            resp = post_with_backoff(
                self._client, self._url,
                json={"input": batch, "model": self.model, "input_type": "document",
                      "output_dimension": EMBED_DIM},
                headers=self._headers, policy=self._policy, label="Voyage",
            )
            body = resp.json()
            data = sorted(body["data"], key=lambda d: d["index"])
            vectors.extend(d["embedding"] for d in data)
            tokens += int(body.get("usage", {}).get("total_tokens", 0))
        _check_dims(vectors, "Voyage")
        return EmbedResult(vectors, tokens, tokens_estimated=False)


class CloudflareEmbedder:
    """Workers AI @cf/baai/bge-m3. The response has no token count, so tokens are estimated."""

    name = "cloudflare"
    MAX_BATCH_ITEMS = 50
    MAX_BATCH_TOKENS = 20_000

    def __init__(self, account_id: str, api_token: str, model: str = CLOUDFLARE_MODEL, *,
                 client: httpx.Client | None = None, policy: RetryPolicy | None = None) -> None:
        if not account_id or not api_token:
            raise EmbedError("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must both be set")
        self.model = model
        self._url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{model}"
        self._headers = {"Authorization": f"Bearer {api_token}"}
        self._client = client or httpx.Client(timeout=60)
        self._policy = policy or RetryPolicy()

    def embed_documents(self, texts: Sequence[str]) -> EmbedResult:
        from chunkers import estimate_tokens

        vectors: list[list[float]] = []
        for batch in _batches(texts, self.MAX_BATCH_ITEMS, self.MAX_BATCH_TOKENS):
            resp = post_with_backoff(
                self._client, self._url, json={"text": batch},
                headers=self._headers, policy=self._policy, label="Cloudflare",
            )
            body = resp.json()
            if not body.get("success", False):
                raise EmbedError(f"Cloudflare: {body.get('errors')}")
            data = body["result"]["data"]
            if len(data) != len(batch):
                raise EmbedError(f"Cloudflare returned {len(data)} vectors for {len(batch)} texts")
            vectors.extend(data)
        _check_dims(vectors, "Cloudflare")
        return EmbedResult(vectors, sum(estimate_tokens(t) for t in texts), tokens_estimated=True)


def make_embedder(provider: str, env: dict[str, str | None]) -> Embedder:
    if provider == "voyage":
        return VoyageEmbedder(env.get("VOYAGE_API_KEY") or "", env.get("VOYAGE_MODEL") or "voyage-4")
    if provider == "cloudflare":
        return CloudflareEmbedder(env.get("CLOUDFLARE_ACCOUNT_ID") or "", env.get("CLOUDFLARE_API_TOKEN") or "")
    raise EmbedError(f"unknown embeddings provider {provider!r} (expected voyage or cloudflare)")

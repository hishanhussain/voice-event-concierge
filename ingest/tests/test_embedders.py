"""Embedder retry behaviour with a mocked HTTP transport (no network)."""

import httpx
import pytest

from embedders import (
    EMBED_DIM,
    BillingError,
    CloudflareEmbedder,
    EmbedError,
    RetryPolicy,
    VoyageEmbedder,
)


def no_sleep_policy(sleeps: list[float]) -> RetryPolicy:
    return RetryPolicy(max_attempts=4, base_delay=1.0, sleep=sleeps.append)


def voyage_ok(request: httpx.Request) -> httpx.Response:
    n = len(__import__("json").loads(request.content)["input"])
    return httpx.Response(200, json={
        "data": [{"index": i, "embedding": [0.0] * EMBED_DIM} for i in range(n)],
        "usage": {"total_tokens": 7 * n},
    })


def test_voyage_retries_429_then_succeeds():
    calls, sleeps = [], []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if len(calls) < 3:
            return httpx.Response(429, headers={"retry-after": "5"},
                                  text="You have not yet added your payment method in the billing page and will have "
                                       "reduced rate limits of 3 RPM and 10K TPM.")
        return voyage_ok(request)

    emb = VoyageEmbedder("k", client=httpx.Client(transport=httpx.MockTransport(handler)),
                         policy=no_sleep_policy(sleeps))
    result = emb.embed_documents(["a", "b"])

    assert len(calls) == 3
    assert sleeps == [5.0, 5.0]  # Retry-After honoured
    assert len(result.vectors) == 2 and result.tokens == 14
    body = __import__("json").loads(calls[-1].content)
    assert body["input_type"] == "document" and body["model"] == "voyage-4"


def test_billing_error_is_not_retried():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(402, text="payment required")

    emb = VoyageEmbedder("k", client=httpx.Client(transport=httpx.MockTransport(handler)),
                         policy=no_sleep_policy([]))
    with pytest.raises(BillingError):
        emb.embed_documents(["a"])
    assert len(calls) == 1


def test_cloudflare_daily_allocation_429_stops():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(429, text="you have used up your daily free allocation of 10,000 neurons")

    emb = CloudflareEmbedder("acct", "tok", client=httpx.Client(transport=httpx.MockTransport(handler)),
                             policy=no_sleep_policy([]))
    with pytest.raises(BillingError):
        emb.embed_documents(["a"])
    assert len(calls) == 1


def test_gives_up_after_max_attempts():
    sleeps: list[float] = []
    handler = lambda request: httpx.Response(503, text="busy")  # noqa: E731
    emb = VoyageEmbedder("k", client=httpx.Client(transport=httpx.MockTransport(handler)),
                         policy=no_sleep_policy(sleeps))
    with pytest.raises(EmbedError):
        emb.embed_documents(["a"])
    assert len(sleeps) == 3


def test_wrong_dimension_rejected():
    handler = lambda request: httpx.Response(  # noqa: E731
        200, json={"success": True, "result": {"data": [[0.0] * 768]}})
    emb = CloudflareEmbedder("acct", "tok", client=httpx.Client(transport=httpx.MockTransport(handler)))
    with pytest.raises(EmbedError, match="1024"):
        emb.embed_documents(["a"])


def test_atlas_key_uses_atlas_host():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return voyage_ok(request)

    for key in ("al-abc", "pa-abc"):
        VoyageEmbedder(key, client=httpx.Client(transport=httpx.MockTransport(handler))).embed_documents(["a"])
    assert seen == ["https://ai.mongodb.com/v1/embeddings", "https://api.voyageai.com/v1/embeddings"]

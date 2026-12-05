import asyncio

import httpx
import pytest

from app import http, llm
from app.config import settings


def _run(handler, model="openai/gpt-oss-20b"):
    async def go():
        http._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        try:
            return await llm.complete(model, [{"role": "user", "content": "hi"}], 50)
        finally:
            await http._client.aclose()
            http._client = None
    return asyncio.run(go())


SSE_OK = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n'


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(settings, "groq_api_key", "k")
    monkeypatch.setattr(settings, "dev_mode", False)
    monkeypatch.setattr(llm, "_RETRY_DELAYS", (0.0, 0.0))


def test_429_is_retried_on_the_sibling_model_and_succeeds():
    seen = []

    def handler(req):
        import json
        seen.append(json.loads(req.content)["model"])
        if len(seen) == 1:
            return httpx.Response(429, text="rate limit", headers={"retry-after": "0"})
        return httpx.Response(200, text=SSE_OK)

    assert _run(handler) == "hello"
    assert len(seen) == 2 and seen[0] != seen[1]


def test_persistent_429_raises_a_rate_error():
    with pytest.raises(llm.LLMError) as e:
        _run(lambda req: httpx.Response(429, text="slow down"))
    assert e.value.kind == "rate"


def test_413_is_not_retried_and_says_too_large():
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(413, text="too large")

    with pytest.raises(llm.LLMError) as e:
        _run(handler)
    assert e.value.kind == "too_large" and len(calls) == 1

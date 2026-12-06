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


GOOGLE = "https://generativelanguage.googleapis.com/v1beta/openai"


def test_text_models_can_be_served_by_another_provider_while_vision_stays_put(monkeypatch):
    monkeypatch.setattr(settings, "_text_base", GOOGLE + "/")  # a trailing slash is fine
    monkeypatch.setattr(settings, "_text_key", "gkey")
    seen = []

    def handler(req):
        seen.append((str(req.url), req.headers["authorization"]))
        return httpx.Response(200, text=SSE_OK)

    assert _run(handler, model="gemini-3.8-flash") == "hello"
    assert seen == [(GOOGLE + "/chat/completions", "Bearer gkey")]
    seen.clear()
    assert _run(handler, model=settings.vision_model) == "hello"  # the vision model is still called on Groq with the Groq key
    assert seen[0][0] == settings.groq_base.rstrip("/") + "/chat/completions" and seen[0][1] == "Bearer k"


def test_text_fallback_model_is_used_on_429_and_gets_no_reasoning_parameter(monkeypatch):
    import json
    monkeypatch.setattr(settings, "_text_base", GOOGLE)
    monkeypatch.setattr(settings, "_text_key", "gkey")
    monkeypatch.setattr(settings, "text_fallback_model", "gemma-3-27b-it")
    monkeypatch.setattr(settings, "reasoning_effort", "low")
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(429, text="quota", headers={"retry-after": "0"}) if len(bodies) == 1 else httpx.Response(200, text=SSE_OK)

    assert _run(handler, model=settings.text_model) == "hello"
    assert bodies[0]["model"] == settings.text_model and bodies[0]["reasoning_effort"] == "low"
    assert bodies[1]["model"] == "gemma-3-27b-it" and "reasoning_effort" not in bodies[1]


def test_no_sibling_guess_on_another_provider_without_a_fallback(monkeypatch):
    monkeypatch.setattr(settings, "_text_base", GOOGLE)
    monkeypatch.setattr(settings, "_text_key", "gkey")
    monkeypatch.setattr(settings, "text_fallback_model", "")
    assert llm.fallback_model(settings.text_model) is None  # Groq's model names do not exist there


def test_missing_key_names_the_provider(monkeypatch):
    monkeypatch.setattr(settings, "_text_base", GOOGLE)
    monkeypatch.setattr(settings, "_text_key", "")
    monkeypatch.setattr(settings, "groq_api_key", "")
    with pytest.raises(llm.LLMError) as e:
        _run(lambda req: httpx.Response(200, text=SSE_OK), model=settings.text_model)
    assert "generativelanguage.googleapis.com" in str(e.value) and "API key" in str(e.value)


def test_usage_is_estimated_when_the_provider_reports_none():
    usage = {}

    async def go():
        http._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(200, text=SSE_OK)))
        try:
            return await llm.complete("openai/gpt-oss-20b", [{"role": "user", "content": "hello there"}], 50, usage)
        finally:
            await http._client.aclose()
            http._client = None

    assert asyncio.run(go()) == "hello"
    assert usage["prompt_tokens"] > 0 and usage["completion_tokens"] > 0 and usage["estimated"] is True


def test_the_env_names_from_google_ai_studio_work_as_aliases():
    import os, subprocess, sys
    env = {**os.environ, "TEXT_MODEL_FAST": "fast-m", "TEXT_MODEL_PRO": "pro-m", "TEXT_BASE": GOOGLE + "/", "TEXT_API_KEY": "gk", "GROQ_API_KEY": "gq", "TEXT_MODEL": "", "MAX_TEXT_MODEL": "", "PRO_TEXT_MODEL": ""}
    out = subprocess.run([sys.executable, "-c", "from app.config import settings as s; print(s.text_model_for('free'), s.text_model_for('go'), s.text_model_for('max'), s.text_model_for('pro'), s.text_base, s.text_api_key, s.vision_api_key)"],
                         capture_output=True, text=True, env=env, cwd=os.path.dirname(os.path.dirname(__file__))).stdout.split()
    assert out == ["fast-m", "fast-m", "pro-m", "pro-m", GOOGLE, "gk", "gq"]

"""The vision model can live on another provider (OpenRouter). These tests pin down how a request is routed."""
import asyncio
import json

import httpx
import pytest

from app import http, llm
from app.config import settings

SSE_OK = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n'
TEXT = "openai/gpt-oss-20b"
OR_VISION = "qwen/qwen3.6-35b-a3b"
GROQ_VISION = "qwen/qwen3.8-27b"
OR_URL, GROQ_URL = "openrouter.ai", "api.groq.com"


def run(handler, model):
    async def go():
        http._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        try:
            return await llm.complete(model, [{"role": "user", "content": "hi"}], 50)
        finally:
            await http._client.aclose()
            http._client = None
    return asyncio.run(go())


class Spy:
    """Records every request and answers from a list of responses (the last one repeats)."""

    def __init__(self, *responses):
        self.responses, self.calls = list(responses), []

    def __call__(self, req):
        body = json.loads(req.content)
        self.calls.append({"host": req.url.host, "auth": req.headers["authorization"], "body": body, "headers": req.headers})
        i = min(len(self.calls) - 1, len(self.responses) - 1)
        return self.responses[i] if self.responses else httpx.Response(200, text=SSE_OK)


def ok():
    return httpx.Response(200, text=SSE_OK)


@pytest.fixture(autouse=True)
def setup(monkeypatch):
    monkeypatch.setattr(settings, "groq_api_key", "groq-key")
    monkeypatch.setattr(settings, "dev_mode", False)
    monkeypatch.setattr(llm, "_RETRY_DELAYS", (0.0, 0.0))
    monkeypatch.setenv("VISION_BASE", "https://openrouter.ai/api/v1")
    monkeypatch.setenv("VISION_API_KEY", "or-key")
    monkeypatch.setattr(settings, "_vision_base", "https://openrouter.ai/api/v1")
    monkeypatch.setattr(settings, "_vision_key", "or-key")
    for k in ("OPENROUTER_API_KEY", "VISION_FALLBACK_BASE", "VISION_FALLBACK_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(settings, "vision_model", OR_VISION)
    monkeypatch.setattr(settings, "vision_fallback_model", GROQ_VISION)
    monkeypatch.setattr(settings, "openrouter_data_collection", "deny")
    monkeypatch.setattr(settings, "openrouter_zdr", False)
    monkeypatch.setattr(settings, "openrouter_providers", [])


def test_vision_goes_to_openrouter_and_text_stays_on_groq():
    spy = Spy()
    assert run(spy, OR_VISION) == "hello" and run(spy, TEXT) == "hello"
    vision, text = spy.calls
    assert (vision["host"], vision["auth"]) == (OR_URL, "Bearer or-key")
    assert (text["host"], text["auth"]) == (GROQ_URL, "Bearer groq-key")
    assert vision["body"]["provider"]["data_collection"] == "deny"  # student screenshots: no providers that keep or train on them
    assert "provider" not in text["body"]  # OpenRouter-only options stay with OpenRouter


def test_the_groq_key_is_never_sent_to_another_provider(monkeypatch):
    monkeypatch.delenv("VISION_API_KEY")
    monkeypatch.setattr(settings, "_vision_key", "")
    spy = Spy()
    with pytest.raises(llm.LLMError) as e:
        run(spy, OR_VISION)
    assert e.value.kind == "auth" and "No API key" in str(e.value)
    assert spy.calls == []  # nothing left the building, least of all the Groq key
    assert settings.vision_api_key == ""


def test_with_nothing_configured_the_vision_model_stays_on_groq_with_the_groq_key(monkeypatch):
    monkeypatch.delenv("VISION_BASE")
    monkeypatch.delenv("VISION_API_KEY")
    monkeypatch.setattr(settings, "_vision_base", "")
    monkeypatch.setattr(settings, "_vision_key", "")
    monkeypatch.setattr(settings, "vision_model", GROQ_VISION)
    monkeypatch.setattr(settings, "vision_fallback_model", "")
    spy = Spy()
    run(spy, GROQ_VISION)
    assert (spy.calls[0]["host"], spy.calls[0]["auth"]) == (GROQ_URL, "Bearer groq-key")


def test_reading_does_not_think_on_openrouter_but_a_direct_answer_may():
    spy = Spy()
    run(spy, OR_VISION)  # normal setting
    tok = llm.vision_reasoning_override.set("none")
    try:
        run(spy, OR_VISION)
    finally:
        llm.vision_reasoning_override.set(None)
    assert spy.calls[0]["body"]["reasoning"] == {"effort": "low"}
    assert spy.calls[1]["body"]["reasoning"] == {"enabled": False}
    assert "reasoning_effort" not in spy.calls[1]["body"]


def test_reasoning_setting_speaks_groqs_dialect_on_groq(monkeypatch):
    monkeypatch.setattr(settings, "_vision_base", "https://api.groq.com/openai/v1")
    monkeypatch.setattr(settings, "_vision_key", "")
    monkeypatch.setattr(settings, "vision_model", GROQ_VISION)
    spy = Spy()
    llm.vision_reasoning_override.set("none")
    try:
        run(spy, GROQ_VISION)
    finally:
        llm.vision_reasoning_override.set(None)
    run(spy, GROQ_VISION)
    assert spy.calls[0]["body"]["reasoning_effort"] == "none"
    assert spy.calls[1]["body"]["reasoning_effort"] == "default"  # Groq's Qwen only knows none/default
    assert spy.calls[0]["auth"] == "Bearer groq-key"  # same provider: the Groq key is the right one


def test_empty_reasoning_setting_sends_nothing(monkeypatch):
    monkeypatch.setattr(settings, "vision_reasoning", "")
    spy = Spy()
    run(spy, OR_VISION)
    assert "reasoning" not in spy.calls[0]["body"] and "reasoning_effort" not in spy.calls[0]["body"]


def test_a_rejected_reasoning_setting_is_dropped_and_the_request_repeated():
    spy = Spy(httpx.Response(400, text='{"error":"unknown parameter: reasoning"}'), ok())
    assert run(spy, OR_VISION) == "hello"
    assert len(spy.calls) == 2 and "reasoning" in spy.calls[0]["body"] and "reasoning" not in spy.calls[1]["body"]


def test_a_400_that_is_not_about_reasoning_is_not_retried_or_failed_over():
    spy = Spy(httpx.Response(400, text="image too small"))
    with pytest.raises(llm.LLMError):
        run(spy, OR_VISION)
    assert len(spy.calls) == 1


def test_openrouter_outage_moves_the_read_to_the_groq_stand_in():
    spy = Spy(httpx.Response(503, text="down"), httpx.Response(503, text="down"), httpx.Response(503, text="down"), ok())
    assert run(spy, OR_VISION) == "hello"
    hosts = [c["host"] for c in spy.calls]
    assert hosts == [OR_URL, OR_URL, OR_URL, GROQ_URL]  # three quiet tries, then the stand-in
    assert spy.calls[-1]["body"]["model"] == GROQ_VISION and spy.calls[-1]["auth"] == "Bearer groq-key"
    assert "provider" not in spy.calls[-1]["body"]  # OpenRouter-only options do not travel to Groq


@pytest.mark.parametrize("status", [402, 401, 404])
def test_no_credit_bad_key_or_missing_model_fail_over_at_once(status):
    spy = Spy(httpx.Response(status, text="nope"), ok())
    assert run(spy, OR_VISION) == "hello"
    assert [c["host"] for c in spy.calls] == [OR_URL, GROQ_URL]


def test_without_a_stand_in_the_error_comes_through(monkeypatch):
    monkeypatch.setattr(settings, "vision_fallback_model", "")
    with pytest.raises(llm.LLMError) as e:
        run(Spy(httpx.Response(429, text="slow")), OR_VISION)
    assert e.value.kind == "rate"


def test_out_of_credit_is_reported_as_our_problem_not_the_users():
    assert llm._kind(402) == "auth"  # the app says "the AI service is not available, we have been told"


def test_a_text_model_never_fails_over_to_the_vision_stand_in():
    spy = Spy(httpx.Response(503, text="down"))
    with pytest.raises(llm.LLMError):
        run(spy, TEXT)
    assert {c["host"] for c in spy.calls} == {GROQ_URL}


def test_once_text_has_been_sent_there_is_no_switch_mid_answer(monkeypatch):
    attempts = []

    async def half_then_fail(model, messages, max_tokens, usage, route):
        attempts.append(model)
        yield "partial "
        raise llm.LLMError("cut", "rate", 429)

    monkeypatch.setattr(llm, "_stream_once", half_then_fail)

    async def go():
        out = []
        with pytest.raises(llm.LLMError):
            async for c in llm.stream_chat(OR_VISION, [{"role": "user", "content": "hi"}], 50):
                out.append(c)
        return out

    assert asyncio.run(go()) == ["partial "] and attempts == [OR_VISION]  # the user would have seen the answer twice


def test_openrouter_routing_options(monkeypatch):
    monkeypatch.setattr(settings, "openrouter_providers", ["DeepInfra", "Parasail"])
    monkeypatch.setattr(settings, "openrouter_zdr", True)
    spy = Spy()
    run(spy, OR_VISION)
    prefs = spy.calls[0]["body"]["provider"]
    assert prefs["order"] == ["DeepInfra", "Parasail"] and prefs["zdr"] is True and prefs["allow_fallbacks"] is True
    assert spy.calls[0]["headers"]["x-title"] == "Lysten"


# ---------- the whole pipeline, with a fake OpenRouter and a fake Groq ----------

def test_a_screenshot_question_is_read_on_openrouter_and_answered_on_groq(monkeypatch):
    import base64
    import os

    os.environ.setdefault("RATE_USER_PER_MIN", "1000")
    from fastapi.testclient import TestClient

    from app import db, main
    from app.store import kv

    kv.d.clear(); db._mem_profiles.clear(); db._pcache.clear()
    monkeypatch.setattr(settings, "env", "dev")
    monkeypatch.setattr(settings, "hide_limits", False)  # this test reads the exact counter
    monkeypatch.setattr(settings, "auth_disabled", True)  # no login in this test (also when this file runs on its own)
    transcript = "HQ furniture makes tables and chairs. Profit Ksh 50 and Ksh 30. Maximise profit."
    seen = []

    def sse(text, usage):
        return httpx.Response(200, text="data: " + json.dumps({"choices": [{"delta": {"content": text}}]}) + "\n\n"
                              "data: " + json.dumps({"choices": [], "usage": usage}) + "\n\ndata: [DONE]\n\n")

    def handler(req):
        body = json.loads(req.content)
        seen.append((req.url.host, req.headers["authorization"], body))
        if req.url.host == OR_URL:
            return sse(transcript, {"prompt_tokens": 2500, "completion_tokens": 40})
        return sse("Answer: 0 tables, 50 chairs.", {"prompt_tokens": 400, "completion_tokens": 300})

    http._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        jpeg = base64.b64encode(b"\xff\xd8\xff\xe0" + b"0" * 32).decode()
        r = TestClient(main.app).post("/v1/act", json={"action": "chat", "source": "screen_visual", "text": "",
                                                       "instruction": "just give the answer", "image_b64": jpeg, "mime": "image/jpeg"})
    finally:
        http._client = None
    ev = [json.loads(l[6:]) for l in r.text.split("\n") if l.startswith("data: ")]
    assert [e["phase"] for e in ev if e["type"] == "phase"] == ["reading", "solving"]
    assert "".join(e.get("t", "") for e in ev if e["type"] == "delta") == "Answer: 0 tables, 50 chairs."
    read, solve = seen
    assert (read[0], read[1]) == (OR_URL, "Bearer or-key") and any(p["type"] == "image_url" for p in read[2]["messages"][-1]["content"])
    assert read[2]["reasoning"] == {"enabled": False}  # copying text does not think
    assert (solve[0], solve[1]) == (GROQ_URL, "Bearer groq-key") and isinstance(solve[2]["messages"][-1]["content"], str)
    assert transcript in solve[2]["messages"][-1]["content"]  # the reasoning model answers from what was read
    done = ev[-1]
    assert done["type"] == "done" and done["remaining"]["visual_day"]["used"] == 1


def test_the_groq_key_is_not_sent_to_another_text_provider_either(monkeypatch):
    monkeypatch.setattr(settings, "_text_base", "https://generativelanguage.googleapis.com/v1beta/openai")
    monkeypatch.setattr(settings, "_text_key", "")
    spy = Spy()
    with pytest.raises(llm.LLMError) as e:
        run(spy, TEXT)
    assert e.value.kind == "auth" and spy.calls == [] and settings.text_api_key == ""


def test_openrouter_alias_key_name_works(monkeypatch):
    monkeypatch.delenv("VISION_API_KEY")
    monkeypatch.setattr(settings, "_vision_key", "")
    monkeypatch.setenv("OPENROUTER_API_KEY", "alias-key")
    spy = Spy()
    run(spy, OR_VISION)
    assert spy.calls[0]["auth"] == "Bearer alias-key"

import asyncio
import json
import logging
from contextlib import aclosing
from contextvars import ContextVar
from dataclasses import dataclass
from typing import AsyncIterator

import httpx

from .config import settings
from .http import client

log = logging.getLogger("lysten.llm")


class LLMError(Exception):
    """kind: rate (429/overloaded), too_large (413), auth (bad key/model), network, other. Lets the app say the real reason."""

    def __init__(self, msg: str, kind: str = "other", status: int = 0, retry_after: float = 0.0):
        super().__init__(msg)
        self.kind, self.status, self.retry_after = kind, status, retry_after


_RETRY_STATUS = {429, 500, 502, 503, 504}
_RETRY_DELAYS = (0.7, 1.8)  # two quiet retries before the user ever sees an error


# Answers that mean "this provider cannot serve you right now": the stand-in vision model may try instead.
_FAILOVER_STATUS = {401, 402, 403, 404}


@dataclass
class Route:
    """Where one request goes: Groq for text, and the vision provider (maybe OpenRouter) for screenshots."""

    base: str
    key: str
    label: str  # for logs and error messages: "Groq", "OpenRouter", ...
    kind: str  # "groq" | "openrouter" | "other"
    is_vision: bool = False


def _flavour(base: str) -> tuple[str, str]:
    b = base.lower()
    if "openrouter.ai" in b:
        return "OpenRouter", "openrouter"
    if "groq.com" in b:
        return "Groq", "groq"
    return base.split("//")[-1].split("/")[0], "other"


def _route(base: str, key: str, is_vision: bool) -> Route:
    label, kind = _flavour(base)
    return Route(base, key, label, kind, is_vision)


def route_for(model: str) -> Route:
    """The vision model goes to the vision provider; every text model stays on Groq."""
    if model == settings.vision_model and model not in settings.all_text_models:
        return _route(settings.vision_base, settings.vision_api_key, True)
    return _route(settings.text_base, settings.text_api_key, False)


def _fallback_route(model: str) -> tuple[str, Route] | None:
    fb = settings.vision_fallback_model
    if model == settings.vision_model and fb and fb != model and model not in settings.all_text_models:
        return fb, _route(settings.vision_fallback_base, settings.vision_fallback_key, True)
    return None


def _reasoning_params(route: Route, effort: str | None) -> dict:
    """The reasoning setting in the dialect of the provider. "none" = do not think (saves the hidden tokens)."""
    if not effort:
        return {}
    if route.kind == "openrouter":
        return {"reasoning": {"enabled": False}} if effort == "none" else {"reasoning": {"effort": effort}}
    if route.kind == "groq":
        # Groq's Qwen models take only "none" or "default"
        return {"reasoning_effort": "none" if effort == "none" else "default"}
    return {"reasoning_effort": effort}


def _provider_prefs(route: Route) -> dict:
    """OpenRouter routing: keep student screenshots away from providers that store or train on prompts."""
    if route.kind != "openrouter":
        return {}
    prefs: dict = {"allow_fallbacks": True}
    if settings.openrouter_data_collection:
        prefs["data_collection"] = settings.openrouter_data_collection
    if settings.openrouter_zdr:
        prefs["zdr"] = True
    if settings.openrouter_providers:
        prefs["order"] = settings.openrouter_providers
    return {"provider": prefs}


def _kind(status: int) -> str:
    if status == 429 or status >= 500:
        return "rate"
    if status == 413:
        return "too_large"
    if status in (400, 401, 402, 403, 404):  # 402 = out of credit at the provider: our problem, not the user's
        return "auth"
    return "other"


def fallback_model(model: str) -> str | None:
    """Groq limits are per model, so when one is rate limited the sibling of the same family is usually free."""
    if model not in settings.all_text_models:
        return None  # the vision model has its own stand-in (VISION_FALLBACK_MODEL), see stream_chat
    if settings.text_fallback_model and settings.text_fallback_model != model:
        return settings.text_fallback_model  # TEXT_FALLBACK_MODEL
    if settings.text_base.rstrip("/") != settings.groq_base.rstrip("/"):
        return None  # the sibling trick below only fits Groq's model names
    other = settings.pro_text_model if model != settings.pro_text_model else settings.text_model
    return other if other and other != model else None


_FLASHCARDS = '[{"q":"Dev question 1?","a":"Dev answer 1"},{"q":"Dev question 2?","a":"Dev answer 2"}]'
_QUIZ = '[{"q":"Dev question?","options":["A","B","C","D"],"answer_index":1}]'


async def _fake(model: str, messages: list[dict]) -> AsyncIterator[str]:
    """Dev mode: canned streamed reply, so the whole app can be tested with no AI cost."""
    last = messages[-1]["content"]
    if isinstance(last, list):
        last = " ".join(p.get("text", "") for p in last if p.get("type") == "text") + " [image attached]"
    last = str(last)
    if "Output valid JSON only" in str(messages[0]["content"]):
        yield _QUIZ if "multiple-choice" in last else _FLASHCARDS
        return
    for word in f"[dev reply from {model}] {' '.join(last.split())[:140]}".split(" "):
        await asyncio.sleep(0.02)
        yield word + " "


def estimate_tokens(messages: list[dict]) -> int:
    """Rough, deliberately a bit high (chars/3). Screenshots are counted as a flat 4500 tokens. This is only the amount
    reserved up front: settle_tokens() replaces it with the provider's real count when the answer is done."""
    n = 0
    for m in messages:
        c = m["content"]
        if isinstance(c, str):
            n += len(c)
        else:
            for part in c:
                n += len(part.get("text", "")) if part.get("type") == "text" else 4500
    return n // 3 + 20


# Set for one request to give its answer more reasoning than the global default (see main.py, the screenshot solving stage).
reasoning_override: ContextVar = ContextVar("reasoning_override", default=None)
# Same idea for the VISION model: main.py sets it to "none" while the screenshot is only being read (copied into text).
vision_reasoning_override: ContextVar = ContextVar("vision_reasoning_override", default=None)


async def stream_chat(
    model: str, messages: list[dict], max_tokens: int | None = None, usage: dict | None = None
) -> AsyncIterator[str]:
    """Yield answer text as it arrives. Reasoning tokens are never forwarded.

    If `usage` is given it is filled with the provider's token counts and finish_reason when
    the provider reports them. Leaving the
    `async with` block (including when the caller is cancelled on Stop or disconnect) closes the
    connection to the provider, so it stops generating.

    A screenshot read that the vision provider cannot serve (rate limit, outage, no credit, bad key or model)
    moves to VISION_FALLBACK_MODEL, but only while nothing has been sent to the app yet.
    """
    if settings.dev_mode and settings.dev_fake_llm:
        async for chunk in _fake(model, messages):
            yield chunk
        return
    sent = False
    fb = _fallback_route(model)
    try:
        async with aclosing(_stream_once(model, messages, max_tokens, usage, route_for(model))) as it:
            async for chunk in it:
                sent = True
                yield chunk
        return
    except LLMError as e:
        if sent or fb is None or not (e.kind in ("rate", "network") or e.status in _FAILOVER_STATUS):
            raise
        log.warning("vision model %s failed (%s %s): trying %s", model, e.kind, e.status, fb[0])
    fb_model, fb_route = fb
    async with aclosing(_stream_once(fb_model, messages, max_tokens, usage, fb_route)) as it:
        async for chunk in it:
            yield chunk


async def _stream_once(
    model: str, messages: list[dict], max_tokens: int | None, usage: dict | None, route: Route
) -> AsyncIterator[str]:
    if not route.key:
        raise LLMError(f"No API key is set for {route.label} (GROQ_API_KEY, or TEXT_API_KEY / VISION_API_KEY)", "auth")
    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "max_tokens": min(max_tokens or settings.max_output_tokens, max(settings.max_output_tokens, settings.max_doc_tokens)),
        "temperature": 0.3,
    }
    effort = reasoning_override.get() or settings.reasoning_effort
    if route.is_vision:
        payload.update(_reasoning_params(route, vision_reasoning_override.get() or settings.vision_reasoning))
    elif effort and model in settings.all_text_models:
        payload["reasoning_effort"] = effort
    payload.update(_provider_prefs(route))
    headers = {"Authorization": f"Bearer {route.key}"}
    if route.kind == "openrouter":
        headers["X-Title"] = "Lysten"
    dropped_reasoning = False
    attempt = 0
    # Retry only BEFORE the first byte of the answer, so the user never sees a half answer repeated.
    while True:
        try:
            cm = client().stream("POST", f"{route.base}/chat/completions", json=payload, headers=headers)
            r = await cm.__aenter__()
        except (httpx.TransportError, httpx.TimeoutException) as e:
            if attempt < len(_RETRY_DELAYS):
                await asyncio.sleep(_RETRY_DELAYS[attempt])
                attempt += 1
                continue
            raise LLMError(f"{route.label} unreachable: {type(e).__name__}", "network") from e
        if r.status_code == 200:
            break
        body = (await r.aread()).decode("utf-8", "ignore")[:300]
        await cm.__aexit__(None, None, None)
        ra = 0.0
        try:
            ra = float(r.headers.get("retry-after", 0))
        except ValueError:
            pass
        has_reasoning = "reasoning" in payload or "reasoning_effort" in payload
        if r.status_code == 400 and route.is_vision and has_reasoning and not dropped_reasoning and "reason" in body.lower():
            # This model or provider does not know the reasoning setting: ask again without it (does not use up a retry)
            log.warning("%s rejected the reasoning setting on %s: sending it without. %s", route.label, model, body[:120])
            payload.pop("reasoning", None)
            payload.pop("reasoning_effort", None)
            dropped_reasoning = True
            continue
        if r.status_code in _RETRY_STATUS and attempt < len(_RETRY_DELAYS):
            log.warning("%s %s on %s (attempt %d): retrying. %s", route.label, r.status_code, payload["model"], attempt + 1, body[:120])
            alt = fallback_model(payload["model"]) if r.status_code == 429 else None
            if alt:
                payload["model"] = alt  # a different model has its own limit
                if alt in settings.all_text_models:
                    if effort:
                        payload["reasoning_effort"] = effort
                else:
                    payload.pop("reasoning_effort", None)  # a stand-in that does not think (e.g. Gemma) would refuse the parameter
            await asyncio.sleep(min(ra, 4.0) if ra else _RETRY_DELAYS[attempt])
            attempt += 1
            continue
        if r.status_code in (401, 402, 403):
            log.critical("%s refused the key, the account or the credit (%s): %s", route.label, r.status_code, body)
        if r.status_code in (400, 404):
            log.error("%s rejected the request or model %s: %s", route.label, payload["model"], body)
        raise LLMError(f"{route.label} {r.status_code}: {body}", _kind(r.status_code), r.status_code, ra)
    emitted = 0
    try:
        async for line in r.aiter_lines():
            if not line.startswith("data: "):
                continue
            data = line[6:].strip()
            if data == "[DONE]":
                break
            try:
                obj = json.loads(data)
            except ValueError:
                continue
            if usage is not None:
                u = obj.get("usage") or (obj.get("x_groq") or {}).get("usage")
                if u:
                    usage["prompt_tokens"] = u.get("prompt_tokens", 0)
                    usage["completion_tokens"] = u.get("completion_tokens", 0)
                for ch in obj.get("choices") or []:
                    if ch.get("finish_reason"):
                        usage["finish_reason"] = ch["finish_reason"]
            try:
                delta = obj["choices"][0]["delta"].get("content")
            except (KeyError, IndexError):
                continue
            if delta:
                emitted += len(delta)
                yield delta
        if usage is not None and not usage.get("prompt_tokens"):
            # Some providers report no token counts while streaming. Estimate, so usage logs and the daily token budget stay honest.
            usage["prompt_tokens"] = estimate_tokens(messages)
            usage["completion_tokens"] = emitted // 3 + 1
            usage["estimated"] = True

    finally:
        await cm.__aexit__(None, None, None)

async def complete(
    model: str, messages: list[dict], max_tokens: int | None = None, usage: dict | None = None
) -> str:
    return "".join([c async for c in stream_chat(model, messages, max_tokens, usage)])

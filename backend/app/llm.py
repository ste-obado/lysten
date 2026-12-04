import asyncio
import json
from contextvars import ContextVar
from typing import AsyncIterator

from .config import settings
from .http import client


class LLMError(Exception):
    pass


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
    """Rough, deliberately a bit high (chars/3). Screenshots are counted as a flat 1500."""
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


async def stream_chat(
    model: str, messages: list[dict], max_tokens: int | None = None, usage: dict | None = None
) -> AsyncIterator[str]:
    """Yield answer text as it arrives. Reasoning tokens are never forwarded.

    If `usage` is given it is filled with the provider's token counts and finish_reason when
    the provider reports them. Leaving the `async with` block (including when the caller is
    cancelled on Stop or disconnect) closes the connection to the provider, so it stops generating.
    """
    if settings.dev_mode and settings.dev_fake_llm:
        async for chunk in _fake(model, messages):
            yield chunk
        return
    if not settings.groq_api_key:
        raise LLMError("GROQ_API_KEY is not set")
    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "max_tokens": min(max_tokens or settings.max_output_tokens, max(settings.max_output_tokens, settings.max_doc_tokens)),
        "temperature": 0.3,
    }
    effort = reasoning_override.get() or settings.reasoning_effort
    if effort and model in settings.all_text_models:
        payload["reasoning_effort"] = effort
    headers = {"Authorization": f"Bearer {settings.groq_api_key}"}
    async with client().stream(
        "POST", f"{settings.groq_base}/chat/completions", json=payload, headers=headers
    ) as r:
        if r.status_code != 200:
            body = (await r.aread()).decode("utf-8", "ignore")[:300]
            raise LLMError(f"Groq {r.status_code}: {body}")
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
                yield delta


async def complete(
    model: str, messages: list[dict], max_tokens: int | None = None, usage: dict | None = None
) -> str:
    return "".join([c async for c in stream_chat(model, messages, max_tokens, usage)])

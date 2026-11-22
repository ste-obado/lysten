import asyncio
import json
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


async def stream_chat(model: str, messages: list[dict]) -> AsyncIterator[str]:
    """Yield answer text as it arrives. Reasoning tokens are never forwarded."""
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
        "max_tokens": settings.max_output_tokens,
        "temperature": 0.3,
    }
    if settings.reasoning_effort and model == settings.text_model:
        payload["reasoning_effort"] = settings.reasoning_effort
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
                delta = json.loads(data)["choices"][0]["delta"].get("content")
            except (ValueError, KeyError, IndexError):
                continue
            if delta:
                yield delta


async def complete(model: str, messages: list[dict]) -> str:
    return "".join([c async for c in stream_chat(model, messages)])

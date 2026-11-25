"""Answer cache for short, generic lookups only (words and phrases).

Long or private text is never cached, so one person's content can never be served to another.
"""
import hashlib

from .actions import ACTIONS
from .store import kv

MAX_CHARS = 50
TTL = 7 * 86400


def cache_key(req, model: str) -> str | None:
    """The model is part of the key: an answer from one plan's model is never served for another's."""
    spec = ACTIONS.get(req.action, {})
    text = " ".join(req.text.split()).lower()
    if not spec.get("cache") or req.source != "selection":
        return None
    if req.instruction or req.history or not text or len(text) > MAX_CHARS:
        return None
    raw = f"{model}|{req.action}|{req.language.lower()}|{text}"
    return "c:" + hashlib.sha256(raw.encode()).hexdigest()


async def get(key: str) -> str | None:
    return await kv.get(key)


async def put(key: str, answer: str) -> None:
    if 0 < len(answer) <= 2000:
        await kv.set(key, answer, TTL)

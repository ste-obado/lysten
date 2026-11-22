"""Tiers, plans and usage counters.

Counting rules (what the user sees as "text" and "screenshots"):
  typed / selection  -> 1 text action
  screen_ocr         -> 1 text action + 1 screenshot   (OCR'd locally, plain text model)
  screen_visual      -> 1 screenshot + 1 visual analysis (vision model, the expensive one)
Counters reset at midnight East Africa Time; weekly counters on the ISO week.
"""
from datetime import datetime, timedelta, timezone

from .store import kv

EAT = timezone(timedelta(hours=3))

# None = no separate cap for that counter.
TIERS = {
    "free": {"text": 30, "shots": None, "visual_day": None, "visual_week": 3},
    "student": {"text": 100, "shots": 15, "visual_day": 5, "visual_week": None},
    "pro": {"text": 200, "shots": None, "visual_day": 20, "visual_week": None},
}

PLANS = {
    "student_daily": {"tier": "student", "kes": 20, "days": 1, "label": "Student, 1 day"},
    "student_weekly": {"tier": "student", "kes": 99, "days": 7, "label": "Student, 1 week"},
    "student_monthly": {"tier": "student", "kes": 299, "days": 30, "label": "Student, 1 month"},
    "pro_monthly": {"tier": "pro", "kes": 799, "days": 30, "label": "Pro, 1 month"},
}

COUNTERS = {
    "typed": [("text", "day")],
    "selection": [("text", "day")],
    "screen_ocr": [("text", "day"), ("shots", "day")],
    "screen_visual": [("shots", "day"), ("visual", "day"), ("visual", "week")],
}
LIMIT_KEY = {
    ("text", "day"): "text",
    ("shots", "day"): "shots",
    ("visual", "day"): "visual_day",
    ("visual", "week"): "visual_week",
}


class LimitError(Exception):
    def __init__(self, counter: str, limit: int, period: str):
        self.counter, self.limit, self.period = counter, limit, period


def _period(period: str):
    now = datetime.now(EAT)
    if period == "day":
        return now.strftime("%Y%m%d"), 2 * 86400
    year, week, _ = now.isocalendar()
    return f"{year}W{week:02d}", 8 * 86400


def _key(uid: str, name: str, period: str):
    stamp, ttl = _period(period)
    return f"u:{uid}:{name}:{period}:{stamp}", ttl


async def consume(uid: str, tier: str, source: str) -> list[str]:
    """Take one unit from every counter this request touches, or raise LimitError."""
    limits = TIERS[tier]
    taken: list[str] = []
    try:
        for name, period in COUNTERS[source]:
            limit = limits[LIMIT_KEY[(name, period)]]
            key, ttl = _key(uid, name, period)
            n = await kv.incr(key, ttl)
            taken.append(key)
            if limit is not None and n > limit:
                raise LimitError(name, limit, period)
    except LimitError:
        await refund(taken)
        raise
    return taken


async def refund(keys: list[str]) -> None:
    for k in keys:
        await kv.decr(k)


async def reset_usage(uid: str) -> None:
    """Dev tool: clear this user's counters for the current day and week."""
    for name, period in LIMIT_KEY:
        key, _ = _key(uid, name, period)
        await kv.delete(key)


async def remaining(uid: str, tier: str) -> dict:
    out = {}
    for (name, period), limit_key in LIMIT_KEY.items():
        limit = TIERS[tier][limit_key]
        if limit is None:
            continue
        key, _ = _key(uid, name, period)
        used = int(await kv.get(key) or 0)
        out[f"{name}_{period}"] = {"used": used, "limit": limit, "left": max(0, limit - used)}
    return out

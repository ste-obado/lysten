"""Tiers, plans and usage counters.

Counting rules (what the user sees as "text actions" and "screen analyses"):
  typed / selection  -> 1 text action
  screen_visual      -> 1 screen analysis (the vision model reads the screenshot, the text model answers; follow-ups on the same
                        screenshot are ordinary text actions)
  (screen_ocr is an older source: it only counts as 1 text action. The app no longer reads screenshots on the device.)
Counters reset at midnight East Africa Time; weekly counters on the ISO week.
Allowances never add up: they are per day for the ONE plan the user has now. Unused allowance expires.
"""
from datetime import datetime, timedelta, timezone

from app.config import settings
from app.store import kv

EAT = timezone(timedelta(hours=3))

# None = no separate cap for that counter.
# tokens_day = daily token budget (input + output, incl. screenshots). It protects you from a few
# huge requests costing more than many small ones, which an action count alone cannot.
TIERS = {
    "free": {"text": 30, "visual_day": 3, "visual_week": None, "tokens_day": 30_000},
    "go": {"text": 50, "visual_day": 10, "visual_week": None, "tokens_day": 70_000},
    "lite": {"text": 75, "visual_day": 20, "visual_week": None, "tokens_day": 110_000},
    "max": {"text": 120, "visual_day": 35, "visual_week": None, "tokens_day": 180_000},
    "pro": {"text": 200, "visual_day": 50, "visual_week": None, "tokens_day": 300_000},
}
TIER_NAMES = {"free": "Free", "go": "Go", "lite": "Lite", "max": "Max", "pro": "Pro"}
# Tier names used before the rename. Read-only: they keep old rows and in-flight payments working.
LEGACY_TIERS = {"student": "lite"}

PLANS = {
    "go_daily": {"tier": "go", "kes": 20, "days": 1, "label": "Go, 1 day"},
    "lite_weekly": {"tier": "lite", "kes": 99, "days": 7, "label": "Lite, 1 week"},
    "max_monthly": {"tier": "max", "kes": 299, "days": 30, "label": "Max, 1 month"},
    "pro_monthly": {"tier": "pro", "kes": 799, "days": 30, "label": "Pro, 1 month"},
}
# One active subscription per user. Rank decides what a purchase means while a plan is active:
# higher rank = upgrade (starts now), same = renewal (extends), lower = downgrade (scheduled for the end).
TIER_RANK = {"free": 0, "go": 1, "lite": 2, "max": 3, "pro": 4}
# A plan marked "retired": True is no longer sold, but it stays in PLANS so the people already on it, payments
# already in flight and refunds keep working at the price they were bought at. To change a price, retire the plan
# and add a new one (see DEPLOY.md, "Changing a price"). Each tier has exactly one plan on sale.
OFFERED = {pid: p for pid, p in PLANS.items() if not p.get("retired")}
PLAN_OF_TIER = {p["tier"]: pid for pid, p in OFFERED.items()}

# Buying the plan you already have is only offered near the end of it (an early renewal).
# Window = the smaller of this many days and a third of the plan's length (Pro/Max 3 days, Lite ~2.3 days, Go 8 hours).
RENEW_WINDOW_DAYS = 3


def renew_window_secs(plan_id: str) -> float:
    return min(RENEW_WINDOW_DAYS * 86400, PLANS[plan_id]["days"] * 86400 / 3)


LEGACY_PLANS = {"student_daily": "go_daily", "student_weekly": "lite_weekly", "student_monthly": "max_monthly"}


def resolve_plan(plan_id: str | None) -> str | None:
    """Current plan id for a current or pre-rename id (same prices), else None."""
    plan_id = LEGACY_PLANS.get(plan_id, plan_id)
    return plan_id if plan_id in PLANS else None


COUNTERS = {
    "typed": [("text", "day")],
    "selection": [("text", "day")],
    "screen_ocr": [("text", "day")],
    "screen_visual": [("visual", "day"), ("visual", "week")],
}
LIMIT_KEY = {
    ("text", "day"): "text",
    ("visual", "day"): "visual_day",
    ("visual", "week"): "visual_week",
}


class CapacityError(Exception):
    """The whole service hit its daily spend ceiling (not this user's fault)."""


class FreePoolError(Exception):
    """All Free-plan users together reached today's shared allowance (paid plans are not affected)."""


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


def _token_keys(uid: str) -> tuple[str, str, int]:
    stamp, ttl = _period("day")
    return f"u:{uid}:tokens:day:{stamp}", f"g:tokens:{stamp}", ttl


async def reserve_tokens(uid: str, tier: str, n: int) -> dict:
    """Reserve n tokens against the user's daily budget and the global ceiling.

    Reserving up front (worst case = input estimate + max output) means concurrent requests
    cannot all slip under the limit. settle_tokens() then corrects it to the real usage.
    """
    ukey, gkey, ttl = _token_keys(uid)
    pkey = gkey.replace("g:tokens:", "g:free_pool:") if tier == "free" else None
    limit = TIERS[tier]["tokens_day"]
    g = await kv.incrby(gkey, n, ttl)
    if g > settings.global_daily_token_ceiling:
        await kv.incrby(gkey, -n, ttl)
        raise CapacityError()
    if pkey and await kv.incrby(pkey, n, ttl) > settings.free_pool_cap:
        await kv.incrby(pkey, -n, ttl)
        await kv.incrby(gkey, -n, ttl)
        raise FreePoolError()
    u = await kv.incrby(ukey, n, ttl)
    if u > limit:
        await kv.incrby(ukey, -n, ttl)
        await kv.incrby(gkey, -n, ttl)
        if pkey:
            await kv.incrby(pkey, -n, ttl)
        raise LimitError("tokens", limit, "day")
    return {"ukey": ukey, "gkey": gkey, "pkey": pkey, "n": n}


async def settle_tokens(res: dict, actual: int) -> None:
    """Replace the reservation with what was really used (0 if nothing was generated)."""
    delta = max(0, actual) - res["n"]
    if delta:
        for k in (res["ukey"], res["gkey"], res.get("pkey")):
            if k:
                await kv.incrby(k, delta, 2 * 86400)


async def tokens_left(uid: str, tier: str) -> dict:
    ukey, _, _ = _token_keys(uid)
    limit = TIERS[tier]["tokens_day"]
    used = int(await kv.get(ukey) or 0)
    return {"used": used, "limit": limit, "left": max(0, limit - used)}


async def refund(keys: list[str]) -> None:
    """Hand back what consume() took."""
    for k in keys:
        await kv.decr(k)


async def reset_usage(uid: str) -> None:
    """Dev tool: clear this user's counters for the current day and week."""
    for name, period in LIMIT_KEY:
        key, _ = _key(uid, name, period)
        await kv.delete(key)
    ukey, _, _ = _token_keys(uid)
    await kv.delete(ukey)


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

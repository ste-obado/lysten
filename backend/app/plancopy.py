"""What each plan says about itself, in words. Numbers stay on the server (HIDE_LIMITS=true), like a pricing page that says
"Higher usage limits" or "Up to 5x Free usage" instead of listing every cap.

Everything here is derived from app/limits.py and the model settings, so it cannot drift from what the plan really gives:
- the multiple is the SMALLER of the text-action ratio and the daily-token-budget ratio against Free (the budget is the real cap),
  rounded down, so the claim is never more generous than the truth;
- "more capable model" appears only for a plan whose text model really differs from the Free one.
"""
from math import floor

from .config import settings
from .limits import OFFERED, TIER_NAMES, TIERS

TAGLINE = {
    "free": "Try Lysten every day, no card needed",
    "go": "A day pass for a busy study day",
    "lite": "A week of steady help",
    "max": "More room, and our most capable model",
    "pro": "For heavy, everyday use",
}
PERIOD = {1: "day", 7: "week", 30: "month"}
ORDER = ["free", "go", "lite", "max", "pro"]
FINE_PRINT = (
    "Usage limits apply and may change. Allowances reset every day at midnight (East Africa Time) and unused allowance does not "
    "carry over. Fair-use rules protect the service for everyone."
)


def usage_multiple(tier: str) -> int:
    """How many times Free's daily usage this plan gives, never rounded up."""
    free, t = TIERS["free"], TIERS[tier]
    return max(1, floor(min(t["text"] / free["text"], t["tokens_day"] / free["tokens_day"])))


def _has_better_model(tier: str) -> bool:
    return settings.text_model_for(tier) != settings.text_model_for("free")


def features(tier: str) -> list[str]:
    if tier == "free":
        return [
            "Ask about text you highlight on any screen",
            "Ask about screenshots: questions, tables and charts",
            "Save answers as Word or PDF on your computer",
            "A fresh daily allowance, every day",
        ]
    out = []
    n = usage_multiple(tier)
    if n >= 2:
        out.append(f"About {n}x the daily usage of Free")
    out.append("A bigger daily allowance for screenshot analyses")
    if _has_better_model(tier):
        out.append("Answers from our larger, more capable model")
    out.append("Everything you get on Free")
    return out


def describe(tier: str) -> dict:
    return {
        "tier": tier,
        "name": TIER_NAMES[tier],
        "tagline": TAGLINE.get(tier, ""),
        "includes": "" if tier == "free" else "Everything in Free, and:" if tier == "go" else f"Everything in {TIER_NAMES[ORDER[ORDER.index(tier) - 1]]}, and:",
        "features": features(tier) if tier == "free" else [f for f in features(tier) if f != "Everything you get on Free"],
    }


def public_plans() -> dict:
    """The /plans answer when limits are hidden: the free plan and each paid plan, with words instead of caps."""
    plans = []
    for pid, p in OFFERED.items():
        d = describe(p["tier"])
        plans.append({"id": pid, "tier": p["tier"], "kes": p["kes"], "days": p["days"], "label": p["label"], "name": TIER_NAMES[p["tier"]],
                      "per": PERIOD.get(p["days"], f"{p['days']} days"), "tagline": d["tagline"], "includes": d["includes"], "features": d["features"]})
    plans.sort(key=lambda x: ORDER.index(x["tier"]))
    return {"free": {**describe("free"), "kes": 0}, "plans": plans, "tier_names": TIER_NAMES, "fine_print": FINE_PRINT}

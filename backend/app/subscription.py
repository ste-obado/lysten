"""Subscription rules. One active plan per user, allowances never add up.

This module is pure (no database, no network). db.py uses it for the in-memory/dev path and for the checkout
check; schema.sql / migrations/004 hold the same rules for Supabase and tests/test_sql.py proves the two agree.

What a purchase means, by the plan the user has RIGHT NOW:

  no active plan            -> START      the plan begins now
  same plan, near its end   -> EXTEND     the same plan runs longer (an early renewal). The daily allowance
                                          does not change: you do not get 2x Pro, you get Pro for longer.
  same plan, not near end   -> refused at checkout (409 already_active)
  higher plan               -> UPGRADE    the higher plan starts now and REPLACES the current one. The unused
                                          value of the old plan is credited as extra days of the new plan.
  lower plan                -> SCHEDULE   paid now, starts when the current plan ends (one slot only;
                                          a second one is refused at checkout with 409 already_scheduled)

A payment that has already succeeded is never thrown away: if the rules above would refuse it (a race between two
checkouts), it is recorded as `unapplied` (no benefits) and logged so it can be refunded.
Refunds take back exactly what that payment gave (see `revoke`).
"""
from dataclasses import dataclass, replace
from datetime import datetime, timedelta

from .limits import LEGACY_TIERS, PLAN_OF_TIER, PLANS, TIER_RANK, renew_window_secs, resolve_plan

START, EXTEND, UPGRADE, SCHEDULE, UNAPPLIED = "start", "extend", "upgrade", "schedule", "unapplied"


@dataclass(frozen=True)
class Sub:
    """The user's subscription state (what profiles stores)."""
    tier: str = "free"
    plan: str | None = None           # plan id running now
    expires: datetime | None = None   # when the running plan ends
    ref: str | None = None            # payment that started the running plan
    next_plan: str | None = None      # a paid downgrade waiting for the running plan to end
    next_ref: str | None = None

    @property
    def active(self) -> bool:
        return self.tier != "free"


FREE = Sub()


class PurchaseBlocked(Exception):
    def __init__(self, code: str, message: str, **extra):
        self.code, self.message, self.extra = code, message, extra


def from_row(row: dict) -> Sub:
    """Read a stored profile row. Rows from before this model (no plan id) are read from their tier."""
    tier = row.get("tier") or "free"
    tier = LEGACY_TIERS.get(tier, tier)
    exp = row.get("tier_expires_at")
    if isinstance(exp, str):
        exp = datetime.fromisoformat(exp.replace("Z", "+00:00"))
    if tier == "free" or not exp:
        return FREE
    plan = resolve_plan(row.get("plan_id")) or PLAN_OF_TIER.get(tier)
    return Sub(tier=tier, plan=plan, expires=exp, ref=row.get("plan_ref"),
               next_plan=row.get("next_plan"), next_ref=row.get("next_ref"))


def to_row(sub: Sub) -> dict:
    return {"tier": sub.tier, "tier_expires_at": sub.expires, "plan_id": sub.plan, "plan_ref": sub.ref,
            "next_plan": sub.next_plan, "next_ref": sub.next_ref}


def _days(plan_id: str) -> timedelta:
    return timedelta(days=PLANS[plan_id]["days"])


def settle(sub: Sub, now: datetime) -> Sub:
    """Bring the state up to `now`: a plan that has ended hands over to the scheduled one (which starts when
    the first ended, not when someone happens to look), or to Free."""
    if sub.tier != "free" and sub.expires and sub.expires <= now:
        if sub.next_plan:
            start = sub.expires
            nxt = Sub(tier=PLANS[sub.next_plan]["tier"], plan=sub.next_plan, expires=start + _days(sub.next_plan),
                      ref=sub.next_ref)
            return settle(nxt, now)
        return FREE
    return sub


def classify(sub: Sub, plan_id: str) -> str:
    """What buying `plan_id` would do to an already settled state."""
    if not sub.active:
        return START
    new, cur = TIER_RANK[PLANS[plan_id]["tier"]], TIER_RANK[sub.tier]
    return UPGRADE if new > cur else EXTEND if new == cur else SCHEDULE


def credit(sub: Sub, plan_id: str, now: datetime) -> timedelta:
    """Unused value of the running plan, as extra time on `plan_id` (never more than one extra period)."""
    if not sub.active or not sub.plan or not sub.expires:
        return timedelta(0)
    old, new = PLANS[sub.plan], PLANS[plan_id]
    left = max(0.0, (sub.expires - now).total_seconds())
    old_per_sec = old["kes"] / (old["days"] * 86400)
    new_per_sec = new["kes"] / (new["days"] * 86400)
    return timedelta(seconds=min(new["days"] * 86400, int(left * old_per_sec / new_per_sec)))


def check_purchase(sub: Sub, plan_id: str, now: datetime) -> dict:
    """The checkout gate. Returns a preview of what the purchase will do, or raises PurchaseBlocked."""
    sub = settle(sub, now)
    action = classify(sub, plan_id)
    if action == EXTEND:
        renew_from = sub.expires - timedelta(seconds=renew_window_secs(plan_id))
        if now < renew_from:
            raise PurchaseBlocked(
                "already_active", "You already have this plan. You can renew it near the end.",
                expires_at=sub.expires.isoformat(), renew_after=renew_from.isoformat())
    if action == SCHEDULE and sub.next_plan:
        raise PurchaseBlocked(
            "already_scheduled", "You already have a plan waiting to start after this one.",
            expires_at=sub.expires.isoformat(), scheduled_plan=sub.next_plan)
    new_sub, _, _ = apply(sub, plan_id, "preview", now)
    return {"action": action, "starts_at": (sub.expires if action == SCHEDULE else now).isoformat(),
            "new_expires_at": (new_sub.expires if action != SCHEDULE else
                               sub.expires + _days(plan_id)).isoformat(),
            "credit_days": round(credit(sub, plan_id, now).total_seconds() / 86400, 2) if action == UPGRADE else 0}


def apply(sub: Sub, plan_id: str, ref: str, now: datetime) -> tuple[Sub, str, int]:
    """Apply a PAID purchase. Returns (new state, action, seconds granted by this payment)."""
    sub = settle(sub, now)
    action = classify(sub, plan_id)
    plan = PLANS[plan_id]
    if action == START:
        grant = _days(plan_id)
        return replace(sub, tier=plan["tier"], plan=plan_id, expires=now + grant, ref=ref), START, int(grant.total_seconds())
    if action == EXTEND:
        grant = _days(plan_id)
        return replace(sub, plan=plan_id, expires=sub.expires + grant), EXTEND, int(grant.total_seconds())
    if action == UPGRADE:
        # The old plan stops here. A scheduled downgrade is lower than the old plan, so it stays valid.
        grant = _days(plan_id) + credit(sub, plan_id, now)
        return replace(sub, tier=plan["tier"], plan=plan_id, expires=now + grant, ref=ref), UPGRADE, int(grant.total_seconds())
    if sub.next_plan:  # SCHEDULE but the single slot is taken: keep what they paid for visible, grant nothing
        return sub, UNAPPLIED, 0
    return replace(sub, next_plan=plan_id, next_ref=ref), SCHEDULE, int(_days(plan_id).total_seconds())


def revoke(sub: Sub, effect: str, plan_id: str, ref: str, granted_secs: int, now: datetime) -> Sub:
    """Take back what one refunded payment gave, and nothing else."""
    sub = settle(sub, now)
    if effect == SCHEDULE and sub.next_ref == ref:
        return replace(sub, next_plan=None, next_ref=None)
    if not sub.active:
        return sub
    if effect in (START, UPGRADE, SCHEDULE) and sub.ref == ref:   # SCHEDULE: it has since become the running plan
        return settle(replace(sub, expires=now), now)
    if effect == EXTEND and PLANS.get(plan_id, {}).get("tier") == PLANS.get(sub.plan, {}).get("tier") is not None:
        return settle(replace(sub, expires=sub.expires - timedelta(seconds=granted_secs)), now)
    return sub
